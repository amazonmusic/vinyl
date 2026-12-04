/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    createEmptyMediaQualityMetadata,
    type DrmControllerEventMap,
    DrmControllerImpl,
    type DrmControllerImplDeps,
    DrmError,
    type DrmInitDataType,
    DrmKeySystem,
    DrmRobustness,
    type EncryptedInitData,
    EXCESSIVE_SESSION_COUNT,
    LICENSE_TIMEOUT,
    type LicenseProvider,
    type LicenseServerOptions,
    clearServiceCertificateCache,
    getCachedServiceCertificate,
    type MediaFormatMetadata,
    ReportableMediaError,
} from '@amazon/vinyl'
import type { EventSpy } from '@amazon/vinyl-util/testUtil'
import { createEventSpy, useMockLogger } from '@amazon/vinyl-util/testUtil'
import {
    Abort,
    base64ToByteArray,
    byteStrToByteArray,
    bufferToBase64,
    Deferred,
    ErrorLevel,
    ErrorOrigin,
    never,
    nextEventAsPromise,
    ReportableError,
    setUserAgent,
    utf16ToUint16Array,
} from '@amazon/vinyl-util'
import {
    flushPromises,
    implementEventFakes,
    MockHTMLAudioElement,
    MockMediaError,
    useMockTime,
} from '@amazon/vinyl-util/browserTestUtil'
import {
    MockCommonEme,
    MockCommonMediaKeys,
    MockCommonMediaKeySession,
    MockCommonMediaKeySystemAccess,
} from '@amazon/vinyl/vinylTestUtil'
import Spy = jasmine.Spy
import createSpy = jasmine.createSpy
import objectContaining = jasmine.objectContaining
import any = jasmine.any

describe('DrmControllerImpl', () => {
    const logger = useMockLogger()
    let activeSessions = 0

    function createMockSession(
        mimeType: string,
        initDataType: DrmInitDataType,
        initData: EncryptedInitData
    ) {
        activeSessions++
        const session = new MockCommonMediaKeySession()
        session.mimeType = mimeType
        session.initDataType = initDataType
        session.initData = initData
        session.dispose.and.callFake(() => activeSessions--)
        return session
    }

    let deps: DrmControllerImplDeps
    let media: MockHTMLAudioElement
    let commonEme: MockCommonEme
    let mediaKeys: MockCommonMediaKeys
    let access: MockCommonMediaKeySystemAccess
    let licenseProvider: Spy<LicenseProvider>
    let drmController: DrmControllerImpl
    let errorSpy: EventSpy<DrmControllerEventMap, 'error'>
    const clock = useMockTime()

    const drmInfo = {
        contentProtections: [
            {
                keySystem: DrmKeySystem.WIDEVINE,
            },
            {
                keySystem: DrmKeySystem.PLAY_READY,
            },
        ],
        mimeType: 'audio/mp4',
        contentType: 'audio',
        encryptionScheme: 'cenc',
        initDataType: 'cenc',
    } as const satisfies MediaFormatMetadata

    beforeEach(() => {
        activeSessions = 0
        media = new MockHTMLAudioElement()
        commonEme = new MockCommonEme()
        licenseProvider = createSpy('LicenseProvider')
        implementEventFakes(media)
        mediaKeys = new MockCommonMediaKeys()
        mediaKeys.keySystem = DrmKeySystem.WIDEVINE
        mediaKeys.createSession.and.callFake(createMockSession)
        mediaKeys.clearFromElement.and.resolveTo(void 0)
        access = new MockCommonMediaKeySystemAccess(DrmKeySystem.WIDEVINE)
        access.createMediaKeys.and.resolveTo(mediaKeys)
        access.keySystem = DrmKeySystem.WIDEVINE
        commonEme.requestMediaKeySystemAccess.and.resolveTo(access)

        deps = {
            media,
            commonEme,
        }

        drmController = new DrmControllerImpl(deps, {
            licenseProvider,
        })
        errorSpy = createEventSpy(drmController, 'error')
    })

    afterEach(() => {
        if (!drmController.disposed) drmController.dispose()
        expectNoErrors()
    })

    function expectNoErrors() {
        expect(errorSpy).not.toHaveBeenCalled()
    }

    function expectError(message: string) {
        expect(errorSpy).toHaveBeenCalledTimes(1)
        const error = errorSpy.calls.mostRecent().args[0].error
        expect(error.message).toEqual(message)
        errorSpy.calls.reset()
    }

    async function emitEncrypted(
        initData: EncryptedInitData | null = new Uint8Array(0),
        initDataType: DrmInitDataType = 'cenc'
    ) {
        const encryptedCb =
            commonEme.addEncryptedListener.calls.mostRecent().args[1]
        encryptedCb({
            initData,
            initDataType,
        })
        await flushPromises()
    }

    /**
     * Gets the key session for the given index, in the order for which it was created.
     * @param index
     */
    function getSession(index: number): MockCommonMediaKeySession {
        return mediaKeys.createSession.calls.all()[index]
            .returnValue as MockCommonMediaKeySession
    }

    /**
     * Simulates a message event for the key session at the given index.
     *
     * @param index The key session, indexed in the order it was created.
     * @param message
     */
    async function emitMessage(
        index: number = 0,
        message: ArrayBuffer = new ArrayBuffer(0)
    ): Promise<void> {
        getSession(index).dispatch('message', {
            message,
        })
        await flushPromises()
    }

    /**
     * Returns the key systems requested from commonEme.
     */
    function getKeySystemsRequested(): readonly DrmKeySystem[] {
        return commonEme.requestMediaKeySystemAccess.calls
            .all()
            .map((call) => call.args[0])
    }

    describe('initializeForPlayback', () => {
        describe('when drmInfo has content encryption', () => {
            describe('and commonEme is null', () => {
                it('emits an error event', () => {
                    drmController = new DrmControllerImpl(
                        {
                            ...deps,
                            commonEme: null,
                        },
                        { licenseProvider }
                    )
                    errorSpy = createEventSpy(drmController, 'error')
                    drmController.initializeForPlayback(null)
                    expectNoErrors()
                    drmController.initializeForPlayback(
                        createEmptyMediaQualityMetadata()
                    )
                    expectNoErrors()
                    drmController.initializeForPlayback(drmInfo)
                    expectError('DRM not supported.')
                })
            })
        })

        it('sorts content protections by priority', async () => {
            commonEme.requestMediaKeySystemAccess.and.callFake((keySystem) => {
                return keySystem === DrmKeySystem.WIDEVINE
                    ? Promise.resolve(access)
                    : Promise.reject(new Error('not supported'))
            })
            drmController = new DrmControllerImpl(deps, {
                keySystems: {
                    [DrmKeySystem.WIDEVINE]: {
                        priority: 1, // lowest priority
                    },
                    [DrmKeySystem.PLAY_READY]: {
                        licenseServer: { url: 'https://example.com/playready' },
                        priority: 2,
                    },
                    [DrmKeySystem.PLAY_READY_3000]: {
                        priority: 3,
                    },
                    [DrmKeySystem.FAIR_PLAY]: {
                        priority: 4,
                    },
                    [DrmKeySystem.FAIR_PLAY_1_0]: {
                        // equal priorities will prefer key systems with licenseServer configuration:
                        licenseServer: { url: 'https://example.com/fps' },
                        priority: 4, // highest priority
                    },
                },
                licenseProvider,
            })
            const mediaKeysSetSpy = createEventSpy(
                drmController,
                'mediaKeysSet'
            )
            const sessionCreateSpy = createEventSpy(
                drmController,
                'sessionCreate'
            )
            drmController.initializeForPlayback(
                {
                    ...drmInfo,
                    contentProtections: [
                        {
                            keySystem: DrmKeySystem.WIDEVINE,
                            pssh: '123',
                        },
                        {
                            keySystem: DrmKeySystem.FAIR_PLAY,
                            pssh: '123',
                        },
                        {
                            keySystem: DrmKeySystem.PLAY_READY,
                            pssh: '123',
                        },
                    ],
                },
                // Pass options (track attribution) so the options-based path is
                // exercised alongside the no-options calls elsewhere.
                { trackUri: 'track-x' }
            )

            await flushPromises()
            expect(mediaKeysSetSpy).toHaveBeenCalledTimes(1)
            expect(sessionCreateSpy).toHaveBeenCalledTimes(1)

            expect(mediaKeys.createSession).toHaveBeenCalledTimes(1)

            expect(getKeySystemsRequested()).toEqual([
                DrmKeySystem.FAIR_PLAY,
                DrmKeySystem.PLAY_READY,
                DrmKeySystem.WIDEVINE,
            ])
        })

        it('reuses an existing session for the same init data across calls', async () => {
            // Two encrypted streams (e.g. audio and video) sharing an init data
            // should share one session rather than create duplicates.
            const withPssh = {
                ...drmInfo,
                contentProtections: [
                    { keySystem: DrmKeySystem.WIDEVINE, pssh: '123' },
                ],
            }
            drmController.initializeForPlayback(withPssh)
            await flushPromises()
            expect(mediaKeys.createSession).toHaveBeenCalledTimes(1)

            drmController.initializeForPlayback(withPssh)
            await flushPromises()
            expect(mediaKeys.createSession).toHaveBeenCalledTimes(1) // reused
            expect(drmController.activeSessions).toBe(1)
        })

        describe('when drmInfo is missing mimeType', () => {
            it('emits an error event', async () => {
                drmController.initializeForPlayback({
                    ...drmInfo,
                    mimeType: null,
                    contentProtections: [
                        {
                            keySystem: DrmKeySystem.WIDEVINE,
                            pssh: '123',
                        },
                    ],
                })
                await errorSpy.next()
                expectError('Encrypted content must have a mimeType.')
            })
        })

        describe('when drmInfo does not contain the current key system', () => {
            it('throws', async () => {
                drmController.initializeForPlayback({
                    ...drmInfo,
                    contentProtections: [
                        {
                            keySystem: DrmKeySystem.WIDEVINE,
                            pssh: '123',
                        },
                    ],
                }) // attaches media keys for Widevine
                await nextEventAsPromise(drmController, 'mediaKeysSet')
                drmController.initializeForPlayback({
                    ...drmInfo,
                    contentProtections: [
                        {
                            keySystem: DrmKeySystem.PLAY_READY,
                            pssh: '123',
                        },
                    ],
                })
                await errorSpy.next()
                expectError(
                    `Encrypted content does not support set keySystem: 'com.widevine.alpha'.`
                )
            })
        })

        describe('when drmInfo does not have initDataType', () => {
            it('defaults to cenc', async () => {
                const sessionCreateSpy = createEventSpy(
                    drmController,
                    'sessionCreate'
                )
                drmController.initializeForPlayback({
                    ...drmInfo,
                    contentProtections: [
                        {
                            keySystem: DrmKeySystem.WIDEVINE,
                            pssh: '123',
                        },
                    ],
                    initDataType: null,
                })
                const keySessionEvent = await sessionCreateSpy.next()
                expect(keySessionEvent).toEqual({
                    initDataType: 'cenc',
                    mimeType: 'audio/mp4',
                })
            })
        })

        describe('when drmInfo does not have contentType', () => {
            it('creates a session with default configuration', async () => {
                drmController = new DrmControllerImpl(deps, {
                    keySystems: {
                        [DrmKeySystem.WIDEVINE]: {
                            licenseServer: { url: 'license-server' },
                        },
                    },
                    licenseProvider,
                })
                const sessionCreateSpy = createEventSpy(
                    drmController,
                    'sessionCreate'
                )
                drmController.initializeForPlayback({
                    ...drmInfo,
                    contentType: null,
                    contentProtections: [
                        {
                            keySystem: DrmKeySystem.WIDEVINE,
                            pssh: '123',
                        },
                    ],
                })
                await sessionCreateSpy.next()
                expect(
                    commonEme.requestMediaKeySystemAccess
                ).toHaveBeenCalledOnceWith(DrmKeySystem.WIDEVINE, [
                    { initDataTypes: ['cenc'] },
                ])
            })
        })
    })

    describe('setBufferingDrmInfo', () => {
        it('resets error event gate', async () => {
            commonEme.requestMediaKeySystemAccess.and.rejectWith(
                new DrmError('expected')
            )
            await emitEncrypted()
            await emitEncrypted()
            await emitEncrypted() // multiple encrypted events should emit only one error event
            expectError(
                'Encrypted content not configured with content protections.'
            )
            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted()
            await emitEncrypted()
            await emitEncrypted()
            expect(errorSpy).toHaveBeenCalledTimes(1)
            const error = errorSpy.calls.mostRecent().args[0].error as DrmError

            expect(error.toJSON()).toEqual(
                objectContaining({
                    message: 'No keySystem supported',
                    extra: {
                        contentProtections: any(Object),
                        attemptedKeySystems: [
                            DrmKeySystem.WIDEVINE,
                            DrmKeySystem.PLAY_READY,
                        ],
                    },
                })
            )
            errorSpy.calls.reset()
        })

        describe('and the passed abort ref is aborted', () => {
            it('closes sessions created with passed abort ref', async () => {
                const abort1 = new Abort()
                drmController.setBufferingDrmInfo(drmInfo, { abort: abort1 })
                await emitEncrypted(new Uint8Array([1]))
                await emitEncrypted(new Uint8Array([2]))
                await emitEncrypted(new Uint8Array([3]))

                const abort2 = new Abort()
                drmController.setBufferingDrmInfo(drmInfo, { abort: abort2 })
                await emitEncrypted(new Uint8Array([4]))
                await emitEncrypted(new Uint8Array([5]))
                await emitEncrypted(new Uint8Array([6]))

                const sessions = mediaKeys.createSession.calls
                    .all()
                    .map(
                        (call) => call.returnValue as MockCommonMediaKeySession
                    )
                expect(sessions.length).withContext('total sessions').toEqual(6)

                abort1.abort()
                expect(
                    sessions.map((session) => session.dispose.calls.count())
                ).toEqual([1, 1, 1, 0, 0, 0]) // Expect first three sessions to have been disposed
                expect(drmController.activeSessions).toEqual(3)

                abort2.abort()
                expect(
                    sessions.map((session) => session.dispose.calls.count())
                ).toEqual([1, 1, 1, 1, 1, 1]) // Expect all sessions to have been disposed
                expect(drmController.activeSessions).toEqual(0)
            })

            it('ignores a session that closes or aborts after disposal', async () => {
                const abort = new Abort()
                drmController.setBufferingDrmInfo(drmInfo, { abort })
                await emitEncrypted(new Uint8Array([1]))
                const session = mediaKeys.createSession.calls.mostRecent()
                    .returnValue as MockCommonMediaKeySession
                drmController.dispose()
                session.dispose.calls.reset()
                // A late 'closed' and a late abort must be ignored after
                // teardown (no re-close, no post-dispose log).
                session.dispatch('closed', { reason: 'closed-by-application' })
                abort.abort()
                expect(session.dispose).not.toHaveBeenCalled()
            })
        })
    })

    describe('when an encrypted event is observed', () => {
        it('throws error if contentProtections are not set', async () => {
            await emitEncrypted()
            expectError(
                'Encrypted content not configured with content protections.'
            )
        })

        it('reuses an existing session when buffering info has been cleared', async () => {
            // Multiple encrypted streams share one controller. One stream can
            // clear its buffering DRM info (a seek, or reaching the end) while
            // another stream's re-appended init segment fires `encrypted` for
            // the same initData. That event must reuse the existing session
            // rather than fail as unconfigured content.
            const initData = new Uint8Array([1, 2, 3])
            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted(initData)
            expect(mediaKeys.createSession).toHaveBeenCalledTimes(1)

            // A concurrent stream clears the shared buffering DRM info...
            drmController.setBufferingDrmInfo(null)

            // ...and the other stream's init append fires `encrypted` again.
            await emitEncrypted(initData)
            expect(errorSpy).not.toHaveBeenCalled()
            expect(mediaKeys.createSession).toHaveBeenCalledTimes(1) // reused
        })

        it('reuses the session when a transformer alters the CDM init data', async () => {
            // A non-identity initDataTransformer changes the bytes handed to the
            // CDM (always the case for FairPlay, or any custom transformer). The
            // reuse check must compare the ORIGINAL init data, not the
            // transformed bytes — otherwise every re-appended init segment fires
            // `encrypted` and spins up a brand-new session instead of recycling.
            const transformed = new Uint8Array([9, 9, 9])
            const controller = new DrmControllerImpl(deps, {
                licenseProvider,
                keySystems: {
                    [DrmKeySystem.WIDEVINE]: {
                        initDataTransformer: () => transformed,
                    },
                },
            })
            const localErrors = createEventSpy(controller, 'error')
            const encryptedCb =
                commonEme.addEncryptedListener.calls.mostRecent().args[1]
            controller.setBufferingDrmInfo(drmInfo)

            encryptedCb({
                initData: new Uint8Array([1, 2, 3]),
                initDataType: 'cenc',
            })
            await flushPromises()
            expect(mediaKeys.createSession).toHaveBeenCalledTimes(1)
            // The session stored the transformed bytes handed to the CDM.
            expect(getSession(0).initData).toEqual(transformed)

            // The same raw init data fires again (e.g. a quality switch
            // re-appends the init segment) — the session must be reused.
            encryptedCb({
                initData: new Uint8Array([1, 2, 3]),
                initDataType: 'cenc',
            })
            await flushPromises()
            expect(localErrors).not.toHaveBeenCalled()
            expect(mediaKeys.createSession).toHaveBeenCalledTimes(1) // reused

            controller.dispose()
        })

        it('ignores encrypted events when the manifest supplies pssh', async () => {
            // The proactive manifest-pssh path owns session creation, so in-band
            // `encrypted` events (e.g. a re-appended init segment on an ABR
            // switch) must not spawn a duplicate session.
            const drmInfoWithPssh = {
                ...drmInfo,
                contentProtections: [
                    { keySystem: DrmKeySystem.WIDEVINE, pssh: 'AAAA' },
                ],
            } as const satisfies MediaFormatMetadata
            drmController.setBufferingDrmInfo(drmInfoWithPssh)

            await emitEncrypted(new Uint8Array([1, 2, 3]))
            expect(errorSpy).not.toHaveBeenCalled()
            expect(mediaKeys.createSession).not.toHaveBeenCalled()
        })

        describe('and the drm controller is disposed', () => {
            it('does nothing', async () => {
                drmController.dispose()
                await emitEncrypted()
                expect(errorSpy).not.toHaveBeenCalled()
            })
        })

        describe('when media keys have not been created', () => {
            it('creates and sets media keys, then creates a session', async () => {
                const sessionCreatSpy = createEventSpy(
                    drmController,
                    'sessionCreate'
                )
                drmController.setBufferingDrmInfo(drmInfo)
                await emitEncrypted()
                expect(
                    commonEme.requestMediaKeySystemAccess
                ).toHaveBeenCalledTimes(1)
                expect(access.createMediaKeys).toHaveBeenCalledTimes(1)
                expect(mediaKeys.setOnElement).toHaveBeenCalledOnceWith(media)
                expect(mediaKeys.createSession).toHaveBeenCalledTimes(1)
                expect(sessionCreatSpy).toHaveBeenCalledOnceWith({
                    mimeType: 'audio/mp4',
                    initDataType: 'cenc',
                })
            })

            it('picks the first supported keySystem', async () => {
                drmController.setBufferingDrmInfo(drmInfo)
                commonEme.requestMediaKeySystemAccess.and.returnValues(
                    Promise.reject(new DrmError('not supported')),
                    Promise.resolve(access)
                )
                await emitEncrypted()
                expect(getKeySystemsRequested()).toEqual([
                    DrmKeySystem.WIDEVINE,
                    DrmKeySystem.PLAY_READY,
                ])
            })

            it('creates key system access from content protection configuration and robustness options for video', async () => {
                drmController = new DrmControllerImpl(deps, {
                    keySystems: {
                        [DrmKeySystem.WIDEVINE]: {
                            licenseServer: { url: 'license-server' },
                            video: {
                                robustness: DrmRobustness.HW_SECURE_DECODE,
                            },
                        },
                    },
                    licenseProvider,
                })
                // Note the contentType incongruity is from Dash referring to contentType as video, audio, text
                // while EME refers to contentType as the mimeType.
                drmController.setBufferingDrmInfo({
                    ...drmInfo,
                    contentType: 'video',
                    mimeType: 'video/mp4',
                })
                const initData = new Uint8Array(0)
                await emitEncrypted(initData, 'webm')
                expect(
                    commonEme.requestMediaKeySystemAccess
                ).toHaveBeenCalledOnceWith(DrmKeySystem.WIDEVINE, [
                    {
                        initDataTypes: ['cenc'],
                        videoCapabilities: [
                            {
                                contentType: 'video/mp4',
                                encryptionScheme: 'cenc',
                                robustness: DrmRobustness.HW_SECURE_DECODE,
                            },
                        ],
                    },
                ])
            })

            it('creates key system access from content protection configuration and robustness options for audio', async () => {
                drmController = new DrmControllerImpl(deps, {
                    keySystems: {
                        [DrmKeySystem.PLAY_READY]: {
                            licenseServer: { url: 'license-server' },
                            audio: {
                                robustness: DrmRobustness.SW_SECURE_DECODE,
                            },
                        },
                    },
                    licenseProvider,
                })
                drmController.setBufferingDrmInfo({
                    ...drmInfo,
                    contentProtections: [
                        {
                            keySystem: DrmKeySystem.PLAY_READY,
                        },
                    ],
                    contentType: 'audio',
                    mimeType: 'audio/mp4',
                })
                const initData = new Uint8Array(0)
                await emitEncrypted(initData, 'cenc')
                expect(
                    commonEme.requestMediaKeySystemAccess
                ).toHaveBeenCalledOnceWith(DrmKeySystem.PLAY_READY, [
                    {
                        initDataTypes: ['cenc'],
                        audioCapabilities: [
                            {
                                contentType: 'audio/mp4',
                                encryptionScheme: 'cenc',
                                robustness: DrmRobustness.SW_SECURE_DECODE,
                            },
                        ],
                    },
                ])
            })

            it('uses SW_SECURE_CRYPTO as default robustness', async () => {
                drmController.setBufferingDrmInfo({
                    ...drmInfo,
                    contentProtections: [
                        {
                            keySystem: DrmKeySystem.WIDEVINE,
                        },
                    ],
                    contentType: 'audio',
                    mimeType: 'audio/mp4',
                })
                await emitEncrypted()
                expect(
                    commonEme.requestMediaKeySystemAccess
                ).toHaveBeenCalledOnceWith(DrmKeySystem.WIDEVINE, [
                    {
                        initDataTypes: ['cenc'],
                        audioCapabilities: [
                            {
                                contentType: 'audio/mp4',
                                encryptionScheme: 'cenc',
                                robustness: DrmRobustness.SW_SECURE_CRYPTO,
                            },
                        ],
                    },
                ])
            })

            for (const keySystem of [
                DrmKeySystem.FAIR_PLAY,
                DrmKeySystem.PLAY_READY,
                DrmKeySystem.CLEAR_KEY,
            ]) {
                it(`requests no robustness by default for ${keySystem}`, async () => {
                    drmController.setBufferingDrmInfo({
                        ...drmInfo,
                        contentProtections: [{ keySystem }],
                        contentType: 'audio',
                        mimeType: 'audio/mp4',
                    })
                    await emitEncrypted()
                    expect(
                        commonEme.requestMediaKeySystemAccess
                    ).toHaveBeenCalledOnceWith(keySystem, [
                        {
                            initDataTypes: ['cenc'],
                            audioCapabilities: [
                                {
                                    contentType: 'audio/mp4',
                                    encryptionScheme: 'cenc',
                                },
                            ],
                        },
                    ])
                })
            }

            it('requests the configured robustness for a non-Widevine key system', async () => {
                drmController.configure({
                    keySystems: {
                        [DrmKeySystem.PLAY_READY]: {
                            audio: {
                                robustness: DrmRobustness.HW_SECURE_CRYPTO,
                            },
                        },
                    },
                })
                drmController.setBufferingDrmInfo({
                    ...drmInfo,
                    contentProtections: [
                        { keySystem: DrmKeySystem.PLAY_READY },
                    ],
                    contentType: 'audio',
                    mimeType: 'audio/mp4',
                })
                await emitEncrypted()
                expect(
                    commonEme.requestMediaKeySystemAccess
                ).toHaveBeenCalledOnceWith(DrmKeySystem.PLAY_READY, [
                    {
                        initDataTypes: ['cenc'],
                        audioCapabilities: [
                            {
                                contentType: 'audio/mp4',
                                encryptionScheme: 'cenc',
                                robustness: DrmRobustness.HW_SECURE_CRYPTO,
                            },
                        ],
                    },
                ])
            })

            describe('when media key initialization fails', () => {
                describe('and the error is silent', () => {
                    beforeEach(() => {
                        access.createMediaKeys.and.rejectWith(
                            new ReportableError(
                                '',
                                ErrorOrigin.INTERNAL,
                                ErrorLevel.SILENT
                            )
                        )
                    })

                    it('does not emit an error event', async () => {
                        drmController.setBufferingDrmInfo(drmInfo)
                        await emitEncrypted()
                        expect(errorSpy).not.toHaveBeenCalled()
                    })
                })

                describe('and the error is not silent', () => {
                    beforeEach(() => {
                        access.createMediaKeys.and.rejectWith(new Error())
                    })

                    it('emits an error event', async () => {
                        drmController.setBufferingDrmInfo(drmInfo)
                        await emitEncrypted()
                        expect(errorSpy).toHaveBeenCalledTimes(1)
                        errorSpy.calls.reset()
                    })
                })
            })

            describe('when drmController is disposed', () => {
                it('does not create a session', async () => {
                    const licenseServerDeferred =
                        new Deferred<LicenseServerOptions>()
                    drmController = new DrmControllerImpl(deps, {
                        keySystems: {
                            [DrmKeySystem.WIDEVINE]: {
                                licenseServer: () => licenseServerDeferred,
                            },
                        },
                    })
                    drmController.setBufferingDrmInfo(drmInfo)
                    await emitEncrypted()
                    expect(drmController.activeSessions).toBe(0)
                    drmController.dispose()
                    licenseServerDeferred.resolve({
                        serverCertificate: 'cert',
                    })
                    await flushPromises()
                    expect(drmController.activeSessions).toBe(0)
                })
            })
        })

        describe('when initData is nullish', () => {
            it('emits an error event', async () => {
                logger.value.debug.calls.reset()
                drmController.setBufferingDrmInfo(drmInfo)
                await emitEncrypted(null)
                expectError(
                    'encrypted event provided null initData. Check CORS policies.'
                )
                expect(mediaKeys.createSession).not.toHaveBeenCalled()
            })
        })

        it('reuses sessions with matching initialization data', async () => {
            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted(new Uint8Array([1, 2, 3]))
            expect(mediaKeys.createSession).toHaveBeenCalledTimes(1)
            mediaKeys.createSession.calls.reset()
            await emitEncrypted(new Uint8Array([1, 2, 3]))
            expect(mediaKeys.createSession).not.toHaveBeenCalled()
            await emitEncrypted(new Uint8Array([4, 5, 6]))
            expect(mediaKeys.createSession).toHaveBeenCalledTimes(1)
        })
    })

    describe('when a session error event is observed', () => {
        it('redispatches the event when first', async () => {
            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted()
            const session = getSession(0)
            expect(errorSpy).not.toHaveBeenCalled()
            session.dispatch('error', {
                target: drmController,
                error: new Error('expected'),
            })
            expect(errorSpy).toHaveBeenCalledOnceWith({
                target: drmController,
                error: new Error('expected'),
            })
            errorSpy.calls.reset()
            session.dispatch('error', {
                target: drmController,
                error: new Error('expected'),
            })
            expect(errorSpy).not.toHaveBeenCalled()
            drmController.setBufferingDrmInfo(drmInfo)
            session.dispatch('error', {
                target: drmController,
                error: new Error('expected2'),
            })
            expect(errorSpy).toHaveBeenCalledOnceWith({
                target: drmController,
                error: new Error('expected2'),
            })
            errorSpy.calls.reset()
        })
    })

    describe('when a session message event is observed', () => {
        it('does not update the session when disposed before the license resolves', async () => {
            let resolveLicense: (key: ArrayBuffer) => void = () => {}
            licenseProvider.and.returnValue(
                new Promise<ArrayBuffer>((res) => {
                    resolveLicense = res
                })
            )
            drmController = new DrmControllerImpl(deps, {
                keySystems: {
                    [DrmKeySystem.WIDEVINE]: {
                        licenseServer: { url: 'http://example.com/widevine' },
                    },
                },
                licenseProvider,
            })
            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc')
            getSession(0).dispatch('message', { message: new ArrayBuffer(1) })
            await flushPromises()
            // License in flight — dispose, then let it resolve.
            drmController.dispose()
            resolveLicense(new ArrayBuffer(2))
            await flushPromises()
            expect(getSession(0).update).not.toHaveBeenCalled()
        })

        it('calls the licenseProvider with resolved licenseServer options', async () => {
            drmController = new DrmControllerImpl(deps, {
                keySystems: {
                    // Configure with the different valid licenseServer configurations
                    [DrmKeySystem.WIDEVINE]: {
                        licenseServer: () => {
                            return Promise.resolve({
                                url: 'http://example.com/widevine',
                            })
                        },
                    },
                    [DrmKeySystem.PLAY_READY]: {
                        licenseServer: () => ({
                            url: 'http://example.com/playready',
                        }),
                    },
                    [DrmKeySystem.FAIR_PLAY]: {
                        licenseServer: {
                            url: 'http://example.com/fairplay',
                        },
                    },
                },
                licenseProvider,
            })

            drmController.setBufferingDrmInfo(drmInfo)

            await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc')
            const message = new ArrayBuffer(1)
            {
                await emitMessage(0, message)
                expect(licenseProvider).toHaveBeenCalledOnceWith(
                    DrmKeySystem.WIDEVINE,
                    {
                        url: 'http://example.com/widevine',
                    },
                    message
                )
            }
            {
                licenseProvider.calls.reset()
                mediaKeys.keySystem = DrmKeySystem.PLAY_READY
                await emitMessage(0, message)
                expect(licenseProvider).toHaveBeenCalledOnceWith(
                    DrmKeySystem.PLAY_READY,
                    {
                        url: 'http://example.com/playready',
                        init: {
                            headers: any(Object),
                        },
                    },
                    message
                )
            }
            {
                licenseProvider.calls.reset()
                mediaKeys.keySystem = DrmKeySystem.FAIR_PLAY
                await emitMessage(0, message)
                expect(licenseProvider).toHaveBeenCalledOnceWith(
                    DrmKeySystem.FAIR_PLAY,
                    {
                        url: 'http://example.com/fairplay',
                    },
                    message
                )
            }
        })

        it('falls back to the wildcard key system license server', async () => {
            drmController = new DrmControllerImpl(deps, {
                keySystems: {
                    // Only a wildcard entry — no per-key-system configuration.
                    '*': {
                        licenseServer: () => ({
                            url: 'http://example.com/wildcard',
                        }),
                    },
                },
                licenseProvider,
            })

            drmController.setBufferingDrmInfo(drmInfo)

            await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc')
            const message = new ArrayBuffer(1)
            await emitMessage(0, message)
            expect(licenseProvider).toHaveBeenCalledOnceWith(
                DrmKeySystem.WIDEVINE,
                { url: 'http://example.com/wildcard' },
                message
            )
        })

        describe('when license takes too long to resolve', () => {
            it('emits an error event', async () => {
                drmController = new DrmControllerImpl(deps, {
                    keySystems: {
                        [DrmKeySystem.WIDEVINE]: {
                            licenseServer: {
                                url: 'http://example.com/widevine',
                            },
                        },
                    },
                    licenseProvider: () => never,
                })
                errorSpy = createEventSpy(drmController, 'error')
                drmController.setBufferingDrmInfo(drmInfo)

                await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc')
                const message = new ArrayBuffer(1)
                await emitMessage(0, message)
                await clock.tick(LICENSE_TIMEOUT)
                expectError('License provider timed out after 90s')
            })
        })

        describe('when the key system is PlayReady', () => {
            it('calls the licenseProvider with unpacked license server options', async () => {
                function setPlayReady() {
                    drmController.setBufferingDrmInfo({
                        ...drmInfo,
                        contentProtections: [
                            {
                                keySystem: DrmKeySystem.PLAY_READY,
                            },
                        ],
                    })
                    mediaKeys.keySystem = DrmKeySystem.PLAY_READY
                }
                {
                    drmController = new DrmControllerImpl(deps, {
                        keySystems: {
                            [DrmKeySystem.PLAY_READY]: {
                                licenseServer: () => ({
                                    url: 'http://example.com/playready',
                                    init: {
                                        headers: [['HeaderA', 'ValueA']],
                                    },
                                }),
                            },
                        },
                        licenseProvider,
                    })

                    const message = new ArrayBuffer(1)
                    setPlayReady()
                    await emitEncrypted()
                    await emitMessage(0, message)
                    expect(licenseProvider).toHaveBeenCalledOnceWith(
                        DrmKeySystem.PLAY_READY,
                        {
                            url: 'http://example.com/playready',
                            init: {
                                headers: {
                                    HeaderA: 'ValueA',
                                    'Content-Type': 'text/xml; charset=utf-8',
                                },
                            },
                        },
                        message
                    )
                }
                {
                    licenseProvider.calls.reset()
                    drmController = new DrmControllerImpl(deps, {
                        keySystems: {
                            [DrmKeySystem.PLAY_READY]: {
                                licenseServer: () => ({
                                    url: 'http://example.com/playready',
                                }),
                            },
                        },
                        licenseProvider,
                    })
                    const challenge = new Uint8Array([1, 2, 3, 4, 5, 6]).buffer
                    // language=XML
                    const xml = `<PlayReadyKeyMessage type="LicenseAcquisition">
       <LicenseAcquisition Version="1">
         <Challenge encoding="base64encoded">${bufferToBase64(challenge)}</Challenge>
         <HttpHeaders>
           <HttpHeader>
             <name>HeaderA</name>
             <value>ValueA</value>
           </HttpHeader>
           <HttpHeader>
             <name>HeaderB</name>
             <value>ValueB</value>
           </HttpHeader>
         </HttpHeaders>
       </LicenseAcquisition>
     </PlayReadyKeyMessage>`
                    const message = utf16ToUint16Array(xml)
                    setPlayReady()
                    await emitEncrypted()
                    await emitMessage(0, message.buffer)
                    expect(licenseProvider).toHaveBeenCalledOnceWith(
                        DrmKeySystem.PLAY_READY,
                        {
                            url: 'http://example.com/playready',
                            init: {
                                headers: {
                                    HeaderA: 'ValueA',
                                    HeaderB: 'ValueB',
                                },
                            },
                        },
                        challenge
                    )
                }
            })
        })

        it('updates the respective session with the license response', async () => {
            drmController.setBufferingDrmInfo(drmInfo)

            await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc') // Create a session
            await emitEncrypted(new Uint8Array([4, 5, 6]), 'cenc') // Creates another session
            await emitEncrypted(new Uint8Array([4, 5, 6]), 'cenc') // Re-uses same session
            expect(activeSessions).toBe(2)
            expect(drmController.activeSessions).toBe(2)

            const message1 = new ArrayBuffer(1)
            const message2 = new ArrayBuffer(2)
            const licenseResponsePromise1 = new Deferred<ArrayBuffer>()
            const licenseResponsePromise2 = new Deferred<ArrayBuffer>()
            licenseProvider.and.returnValues(
                licenseResponsePromise1,
                licenseResponsePromise2
            )

            await emitMessage(0, message1)

            expect(licenseProvider).toHaveBeenCalledOnceWith(
                DrmKeySystem.WIDEVINE,
                {},
                message1
            )

            licenseProvider.calls.reset()
            await emitMessage(1, message2)

            expect(licenseProvider).toHaveBeenCalledOnceWith(
                DrmKeySystem.WIDEVINE,
                {},
                message2
            )

            const licenseResponse1 = new Uint8Array(1)
            const licenseResponse2 = new Uint8Array(2)
            licenseResponsePromise1.resolve(licenseResponse1.buffer)
            licenseResponsePromise2.resolve(licenseResponse2.buffer)

            await flushPromises()

            expect(getSession(0).update).toHaveBeenCalledOnceWith(
                licenseResponse1.buffer
            )
            expect(getSession(1).update).toHaveBeenCalledOnceWith(
                licenseResponse2.buffer
            )
        })

        describe('when the session is closed', () => {
            it('removes the closed session', async () => {
                drmController.setBufferingDrmInfo(drmInfo)
                await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc')
                const sessionCloseSpy = createEventSpy(
                    drmController,
                    'sessionClose'
                )
                expect(drmController.activeSessions).toBe(1)
                getSession(0).dispatch('closed', {
                    reason: 'closed-by-application',
                })
                await flushPromises()
                expect(drmController.activeSessions).toBe(0)
                expect(sessionCloseSpy).toHaveBeenCalledTimes(1)
            })
        })

        describe('when the session is disposed', () => {
            it('does not update the closed session', async () => {
                drmController.setBufferingDrmInfo(drmInfo)
                await emitEncrypted(new Uint8Array(0), 'cenc')
                const licenseResponsePromise = new Deferred<ArrayBuffer>()
                licenseProvider.and.returnValue(licenseResponsePromise)

                const session = getSession(0)
                await emitMessage()

                session.disposed = true
                licenseResponsePromise.resolve(new Uint8Array(1).buffer)
                await licenseResponsePromise
                expect(session.update).not.toHaveBeenCalled()
            })
        })

        describe('when the license provider rejects', () => {
            it('emits an error event', async () => {
                const initData = new Uint8Array(0)
                drmController.setBufferingDrmInfo(drmInfo)
                await emitEncrypted(initData, 'cenc')

                const error = new Error('expected license error')
                licenseProvider.and.rejectWith(error)

                expect(errorSpy).not.toHaveBeenCalled()
                await emitMessage()
                expectError('expected license error')
            })
        })

        describe('when message is not an ArrayBuffer', () => {
            it('emits an error event', async () => {
                drmController.setBufferingDrmInfo(drmInfo)

                const initData = new Uint8Array(0)
                await emitEncrypted(initData, 'cenc')

                await emitMessage(
                    0,
                    // @ts-expect-error Expected ArrayBuffer
                    null
                )
                expectError(
                    'Expected: instance of ArrayBuffer, but was: null. At: message'
                )
            })
        })
    })

    describe('load span metrics', () => {
        it('measures the license exchange as a load span', async () => {
            licenseProvider.and.resolveTo(new Uint8Array([1]).buffer)
            const spy = createEventSpy(drmController, 'loadSpanMeasured')
            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc')
            await emitMessage(0, new ArrayBuffer(1))
            expect(spy).toHaveBeenCalledWith(
                objectContaining({
                    kind: 'license',
                    startTime: any(Number),
                    endTime: any(Number),
                })
            )
        })

        it('measures the key setup, contiguous with and before the license', async () => {
            licenseProvider.and.resolveTo(new Uint8Array([1]).buffer)
            const spy = createEventSpy(drmController, 'loadSpanMeasured')
            drmController.setBufferingDrmInfo(drmInfo, { trackUri: 'track-a' })
            await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc')
            await emitMessage(0, new ArrayBuffer(1))
            const spans = spy.calls.all().map((call) => call.args[0])
            expect(spans.map((span) => span.kind)).toEqual([
                'keySetup',
                'license',
            ])
            const [keySetup, license] = spans
            expect(keySetup.trackUri).toEqual('track-a')
            expect(keySetup.endTime).toEqual(license.startTime)
        })

        it('carries the content mime and content type on the license span', async () => {
            licenseProvider.and.resolveTo(new Uint8Array([1]).buffer)
            const spy = createEventSpy(drmController, 'loadSpanMeasured')
            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc')
            await emitMessage(0, new ArrayBuffer(1))
            expect(spy).toHaveBeenCalledWith(
                objectContaining({
                    kind: 'license',
                    mimeType: 'audio/mp4',
                    contentType: 'audio',
                })
            )
        })

        it('does not measure a failed license exchange', async () => {
            licenseProvider.and.rejectWith(new Error('license failed'))
            const spy = createEventSpy(drmController, 'loadSpanMeasured')
            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc')
            await emitMessage(0, new ArrayBuffer(1))
            // Setup completed at the message, so keySetup is still measured.
            expect(spy).not.toHaveBeenCalledWith(
                objectContaining({ kind: 'license' })
            )
            errorSpy.calls.reset()
        })

        it('measures key setup only for the first session of a track load', async () => {
            licenseProvider.and.resolveTo(new Uint8Array([1]).buffer)
            const spy = createEventSpy(drmController, 'loadSpanMeasured')
            drmController.setBufferingDrmInfo(drmInfo, { trackUri: 'track-a' })
            await emitEncrypted(new Uint8Array([1]), 'cenc')
            await emitEncrypted(new Uint8Array([2]), 'cenc')
            expect(mediaKeys.createSession).toHaveBeenCalledTimes(2)
            await emitMessage(0, new ArrayBuffer(1))
            await emitMessage(1, new ArrayBuffer(1))
            const keySetupSpans = spy.calls
                .all()
                .filter((call) => call.args[0].kind === 'keySetup')
            expect(keySetupSpans.length).toEqual(1)
        })

        it('attributes the license span to the buffering track uri', async () => {
            licenseProvider.and.resolveTo(new Uint8Array([1]).buffer)
            const spy = createEventSpy(drmController, 'loadSpanMeasured')
            drmController.setBufferingDrmInfo(drmInfo, { trackUri: 'track-a' })
            await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc')
            await emitMessage(0, new ArrayBuffer(1))
            expect(spy).toHaveBeenCalledWith(
                objectContaining({
                    kind: 'license',
                    trackUri: 'track-a',
                })
            )
        })

        it('omits the track uri when the buffering track is unknown', async () => {
            licenseProvider.and.resolveTo(new Uint8Array([1]).buffer)
            const spy = createEventSpy(drmController, 'loadSpanMeasured')
            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc')
            await emitMessage(0, new ArrayBuffer(1))
            expect(spy.calls.mostRecent().args[0].trackUri).toBeUndefined()
        })

        it('disambiguates concurrent license exchanges per key session', async () => {
            // The controller is shared: it can hold sessions for the active and
            // a preloaded track at once. Each session captures its own track uri
            // at creation, so a license span attributes to the session's track
            // even though the controller's buffering track has since changed.
            licenseProvider.and.resolveTo(new Uint8Array([1]).buffer)
            const spy = createEventSpy(drmController, 'loadSpanMeasured')

            drmController.setBufferingDrmInfo(drmInfo, {
                trackUri: 'track-active',
            })
            await emitEncrypted(new Uint8Array([1]), 'cenc')

            drmController.setBufferingDrmInfo(drmInfo, {
                trackUri: 'track-preloaded',
            })
            await emitEncrypted(new Uint8Array([2]), 'cenc')

            expect(mediaKeys.createSession).toHaveBeenCalledTimes(2)

            // Resolve the preloaded session's license first, then the active
            // one, to prove attribution does not depend on resolution order or
            // on the controller's current buffering track.
            await emitMessage(1, new ArrayBuffer(1))
            await emitMessage(0, new ArrayBuffer(1))

            const licenseTrackUris = spy.calls
                .all()
                .map((call) => call.args[0])
                .filter((span) => span.kind === 'license')
                .map((span) => span.trackUri)
            expect(licenseTrackUris.length).toEqual(2)
            expect(licenseTrackUris).toContain('track-preloaded')
            expect(licenseTrackUris).toContain('track-active')
        })
    })

    describe('serverCertificate', () => {
        describe('when a session emits keyStatusesChange', () => {
            it('emits keyStatusesChange with the key system and track', async () => {
                const keyStatusesSpy = createEventSpy(
                    drmController,
                    'keyStatusesChange'
                )
                drmController.setBufferingDrmInfo(drmInfo, {
                    trackUri: 'track-1',
                })
                await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc')
                const keyStatuses = [
                    {
                        keyId: new Uint8Array([4, 5]).buffer,
                        status: 'usable' as const,
                    },
                ]

                getSession(0).dispatch('keyStatusesChange', { keyStatuses })

                expect(keyStatusesSpy).toHaveBeenCalledOnceWith({
                    keySystem: DrmKeySystem.WIDEVINE,
                    keyStatuses,
                    trackUri: 'track-1',
                })
            })

            it('does not emit after being disposed', async () => {
                const keyStatusesSpy = createEventSpy(
                    drmController,
                    'keyStatusesChange'
                )
                drmController.setBufferingDrmInfo(drmInfo)
                await emitEncrypted(new Uint8Array([1, 2, 3]), 'cenc')
                const session = getSession(0)
                drmController.dispose()

                session.dispatch('keyStatusesChange', { keyStatuses: [] })

                expect(keyStatusesSpy).not.toHaveBeenCalled()
            })
        })

        describe('when keySystem is FAIR_PLAY_2_0', () => {
            const contentId = '0b5689bb-4171-97e5-c280-99f7abe4004f'
            const certificate = new Uint8Array([1, 2, 3, 4])
            const certificateRequest = byteStrToByteArray('certificate').buffer

            beforeEach(() => {
                drmController = new DrmControllerImpl(deps, {
                    keySystems: {
                        [DrmKeySystem.FAIR_PLAY_2_0]: {
                            licenseServer: {
                                serverCertificate: certificate.buffer,
                            },
                        },
                    },
                    licenseProvider,
                })
                errorSpy = createEventSpy(drmController, 'error')
                mediaKeys.keySystem = DrmKeySystem.FAIR_PLAY_2_0
                drmController.setBufferingDrmInfo({
                    ...drmInfo,
                    initDataType: 'sinf',
                    contentProtections: [
                        { keySystem: DrmKeySystem.FAIR_PLAY_2_0, contentId },
                    ],
                })
            })

            it('starts the session from the content id instead of the encrypted init data', async () => {
                await emitEncrypted(new Uint8Array([9, 9, 9]), 'sinf')
                expect(mediaKeys.createSession).toHaveBeenCalledOnceWith(
                    drmInfo.mimeType,
                    'sinf',
                    byteStrToByteArray(contentId)
                )
            })

            it('reuses the session for another encrypted event with the same content id', async () => {
                await emitEncrypted(new Uint8Array([9, 9, 9]), 'sinf')
                await emitEncrypted(new Uint8Array([8, 8, 8]), 'sinf')
                expect(mediaKeys.createSession).toHaveBeenCalledTimes(1)
            })

            it('answers the certificate request with the server certificate', async () => {
                await emitEncrypted(new Uint8Array([9, 9, 9]), 'sinf')
                await emitMessage(0, certificateRequest)

                expect(getSession(0).update).toHaveBeenCalledOnceWith(
                    certificate.buffer
                )
                expect(licenseProvider).not.toHaveBeenCalled()
            })

            it('does not answer the certificate request on a disposed session', async () => {
                await emitEncrypted(new Uint8Array([9, 9, 9]), 'sinf')
                getSession(0).disposed = true
                await emitMessage(0, certificateRequest)

                expect(getSession(0).update).not.toHaveBeenCalled()
            })

            it('requests a license for the message after the certificate request', async () => {
                const spc = new ArrayBuffer(8)
                const ckc = new ArrayBuffer(4)
                licenseProvider.and.resolveTo(ckc)
                await emitEncrypted(new Uint8Array([9, 9, 9]), 'sinf')
                await emitMessage(0, certificateRequest)
                await emitMessage(0, spc)

                expect(licenseProvider).toHaveBeenCalledOnceWith(
                    DrmKeySystem.FAIR_PLAY_2_0,
                    { serverCertificate: certificate.buffer },
                    spc
                )
                expect(getSession(0).update).toHaveBeenCalledWith(ckc)
            })

            it('emits an error when the protection has no content id', async () => {
                drmController.setBufferingDrmInfo({
                    ...drmInfo,
                    initDataType: 'sinf',
                    contentProtections: [
                        { keySystem: DrmKeySystem.FAIR_PLAY_2_0 },
                    ],
                })
                await emitEncrypted(new Uint8Array([9, 9, 9]), 'sinf')
                expectError('FairPlay 2.0 requires a content id')
            })

            it('emits an error when certificate data was not configured', async () => {
                drmController = new DrmControllerImpl(deps, {
                    licenseProvider,
                })
                errorSpy = createEventSpy(drmController, 'error')
                drmController.setBufferingDrmInfo({
                    ...drmInfo,
                    initDataType: 'sinf',
                    contentProtections: [
                        { keySystem: DrmKeySystem.FAIR_PLAY_2_0, contentId },
                    ],
                })
                await emitEncrypted(new Uint8Array([9, 9, 9]), 'sinf')
                await emitMessage(0, certificateRequest)
                expectError('FairPlay requires certificate data')
            })

            it('treats a certificate request from another key system as a license challenge', async () => {
                mediaKeys.keySystem = DrmKeySystem.FAIR_PLAY
                drmController.setBufferingDrmInfo({
                    ...drmInfo,
                    contentProtections: [{ keySystem: DrmKeySystem.FAIR_PLAY }],
                })
                await emitEncrypted(new Uint8Array([9, 9, 9]), 'cenc')
                await emitMessage(0, certificateRequest)
                expect(licenseProvider).toHaveBeenCalledTimes(1)
            })
        })

        describe('when keySystem is FAIR_PLAY_1_0', () => {
            it('initializes sessions using createFairPlaySessionInitData', async () => {
                // These data were extracted from a catalog track, asin://B0B5HKZZ98.
                const initData = base64ToByteArray(
                    'VAAAAHMAawBkADoALwAvADAAYgA1ADYAOAA5AGIAYgAtADQAMQA3ADEALQA5ADcAZQA1AC0AYwAyADgAMAAtADkAOQBmADcAYQBiAGUANAAwADAANABmAA=='
                )
                const certBase64 =
                    'MIIE1TCCA72gAwIBAgIIFW3qWt9NdaQwDQYJKoZIhvcNAQEFBQAwfzELMAkGA1UEBhMCVVMxEzARBgNVBAoMCkFwcGxlIEluYy4xJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MTMwMQYDVQQDDCpBcHBsZSBLZXkgU2VydmljZXMgQ2VydGlmaWNhdGlvbiBBdXRob3JpdHkwHhcNMTQwODI3MTcwMjI3WhcNMTYwODI3MTcwMjI3WjBuMQswCQYDVQQGEwJVUzETMBEGA1UECgwKQW1hem9uLmNvbTEWMBQGA1UECwwNRGlnaXRhbCBWaWRlbzEyMDAGA1UEAwwpRlBTIGZvciBBbWF6b24gSW5zdGFudCBWaWRlbyBhcHBsaWNhdGlvbnMwgZ8wDQYJKoZIhvcNAQEBBQADgY0AMIGJAoGBAKTLDDVOTIYAGQO0nwblswQ3jjz4sc9tD7dYdxTgaAekFadAJdcsiOwCtudDLunhE3q4uNMQtAh4UExvzL9pUxhnzyeuAmHOTI8vUCCcVD2mt03w98EUFXpUU82s5EauWX8rrUI07FCdWdnD3ylj/eIVdbbQhKcvkvoipiCO4fedAgMBAAGjggHoMIIB5DAdBgNVHQ4EFgQUW+PdiCeqmpoNPwdJIng5MA465MYwDAYDVR0TAQH/BAIwADAfBgNVHSMEGDAWgBRj5EdUy4VxWUYsg6zMRDFkZwMsvjCB4gYDVR0gBIHaMIHXMIHUBgkqhkiG92NkBQEwgcYwgcMGCCsGAQUFBwICMIG2DIGzUmVsaWFuY2Ugb24gdGhpcyBjZXJ0aWZpY2F0ZSBieSBhbnkgcGFydHkgYXNzdW1lcyBhY2NlcHRhbmNlIG9mIHRoZSB0aGVuIGFwcGxpY2FibGUgc3RhbmRhcmQgdGVybXMgYW5kIGNvbmRpdGlvbnMgb2YgdXNlLCBjZXJ0aWZpY2F0ZSBwb2xpY3kgYW5kIGNlcnRpZmljYXRpb24gcHJhY3RpY2Ugc3RhdGVtZW50cy4wNQYDVR0fBC4wLDAqoCigJoYkaHR0cDovL2NybC5hcHBsZS5jb20va2V5c2VydmljZXMuY3JsMA4GA1UdDwEB/wQEAwIFIDAuBgsqhkiG92NkBg0BAwEB/wQcAXA1O2DFgVbri+9ptKoYMZ/p8CQpC6dMjuxHqzA4BgsqhkiG92NkBg0BBAEB/wQmASf94c8MkzPOIrjZGeyjlFaiDcQlWfRzqMe/ZMSbmtmEEWv/xP4wDQYJKoZIhvcNAQEFBQADggEBAIKRz+hZDC2v99OCaqJY/6+L1EUJscv2hP6MC5yKSte0rkwuJUYIFbzBUlmyq39Osli5ma+5afrCgTy0Rtw3QVPeZDI47zWfBVNQrgwh+eQ9Gg1pGM6V5MXP4SVsC6MkuygPfQr4fz0WDewfBBU6V13LZr7Y0jZ2AMmrit5W+i11uvL/6oKtA6AYsdX/MWt+IgBkt2prRwxf2S2w0rp41Azzg1a7lXeTqJ5uI22NkjmsjLw0PjnjOKyc0FR96iHW2VbCa+ev1fejVcCJolgVEPd/rZNrRomKvfkEjy1hbVtoxc2W9ndvLt7fU6I5MRCFIWGEHQfK5iYyZLuaX5CmGxg='
                drmController = new DrmControllerImpl(deps, {
                    keySystems: {
                        [DrmKeySystem.FAIR_PLAY_1_0]: {
                            licenseServer: {
                                serverCertificate: certBase64,
                            },
                        },
                    },
                    licenseProvider,
                })
                drmController.setBufferingDrmInfo({
                    ...drmInfo,
                    contentProtections: [
                        {
                            keySystem: DrmKeySystem.FAIR_PLAY,
                        },
                    ],
                })
                mediaKeys.keySystem = DrmKeySystem.FAIR_PLAY_1_0
                await emitEncrypted(initData, 'cenc')

                const expected =
                    'VAAAAHMAawBkADoALwAvADAAYgA1ADYAOAA5AGIAYgAtADQAMQA3ADEALQA5ADcAZQA1AC0AYwAyADgAMAAtADkAOQBmADcAYQBiAGUANAAwADAANABmAEgAAAAwAGIANQA2ADgAOQBiAGIALQA0ADEANwAxAC0AOQA3AGUANQAtAGMAMgA4ADAALQA5ADkAZgA3AGEAYgBlADQAMAAwADQAZgDZBAAAMIIE1TCCA72gAwIBAgIIFW3qWt9NdaQwDQYJKoZIhvcNAQEFBQAwfzELMAkGA1UEBhMCVVMxEzARBgNVBAoMCkFwcGxlIEluYy4xJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MTMwMQYDVQQDDCpBcHBsZSBLZXkgU2VydmljZXMgQ2VydGlmaWNhdGlvbiBBdXRob3JpdHkwHhcNMTQwODI3MTcwMjI3WhcNMTYwODI3MTcwMjI3WjBuMQswCQYDVQQGEwJVUzETMBEGA1UECgwKQW1hem9uLmNvbTEWMBQGA1UECwwNRGlnaXRhbCBWaWRlbzEyMDAGA1UEAwwpRlBTIGZvciBBbWF6b24gSW5zdGFudCBWaWRlbyBhcHBsaWNhdGlvbnMwgZ8wDQYJKoZIhvcNAQEBBQADgY0AMIGJAoGBAKTLDDVOTIYAGQO0nwblswQ3jjz4sc9tD7dYdxTgaAekFadAJdcsiOwCtudDLunhE3q4uNMQtAh4UExvzL9pUxhnzyeuAmHOTI8vUCCcVD2mt03w98EUFXpUU82s5EauWX8rrUI07FCdWdnD3ylj/eIVdbbQhKcvkvoipiCO4fedAgMBAAGjggHoMIIB5DAdBgNVHQ4EFgQUW+PdiCeqmpoNPwdJIng5MA465MYwDAYDVR0TAQH/BAIwADAfBgNVHSMEGDAWgBRj5EdUy4VxWUYsg6zMRDFkZwMsvjCB4gYDVR0gBIHaMIHXMIHUBgkqhkiG92NkBQEwgcYwgcMGCCsGAQUFBwICMIG2DIGzUmVsaWFuY2Ugb24gdGhpcyBjZXJ0aWZpY2F0ZSBieSBhbnkgcGFydHkgYXNzdW1lcyBhY2NlcHRhbmNlIG9mIHRoZSB0aGVuIGFwcGxpY2FibGUgc3RhbmRhcmQgdGVybXMgYW5kIGNvbmRpdGlvbnMgb2YgdXNlLCBjZXJ0aWZpY2F0ZSBwb2xpY3kgYW5kIGNlcnRpZmljYXRpb24gcHJhY3RpY2Ugc3RhdGVtZW50cy4wNQYDVR0fBC4wLDAqoCigJoYkaHR0cDovL2NybC5hcHBsZS5jb20va2V5c2VydmljZXMuY3JsMA4GA1UdDwEB/wQEAwIFIDAuBgsqhkiG92NkBg0BAwEB/wQcAXA1O2DFgVbri+9ptKoYMZ/p8CQpC6dMjuxHqzA4BgsqhkiG92NkBg0BBAEB/wQmASf94c8MkzPOIrjZGeyjlFaiDcQlWfRzqMe/ZMSbmtmEEWv/xP4wDQYJKoZIhvcNAQEFBQADggEBAIKRz+hZDC2v99OCaqJY/6+L1EUJscv2hP6MC5yKSte0rkwuJUYIFbzBUlmyq39Osli5ma+5afrCgTy0Rtw3QVPeZDI47zWfBVNQrgwh+eQ9Gg1pGM6V5MXP4SVsC6MkuygPfQr4fz0WDewfBBU6V13LZr7Y0jZ2AMmrit5W+i11uvL/6oKtA6AYsdX/MWt+IgBkt2prRwxf2S2w0rp41Azzg1a7lXeTqJ5uI22NkjmsjLw0PjnjOKyc0FR96iHW2VbCa+ev1fejVcCJolgVEPd/rZNrRomKvfkEjy1hbVtoxc2W9ndvLt7fU6I5MRCFIWGEHQfK5iYyZLuaX5CmGxg='
                expect(mediaKeys.createSession).toHaveBeenCalledOnceWith(
                    drmInfo.mimeType,
                    'cenc',
                    base64ToByteArray(expected)
                )
            })

            it('accepts ArrayBuffer serverCertificate', async () => {
                const initData = base64ToByteArray(
                    'VAAAAHMAawBkADoALwAvADAAYgA1ADYAOAA5AGIAYgAtADQAMQA3ADEALQA5ADcAZQA1AC0AYwAyADgAMAAtADkAOQBmADcAYQBiAGUANAAwADAANABmAA=='
                )
                const certBase64 =
                    'MIIE1TCCA72gAwIBAgIIFW3qWt9NdaQwDQYJKoZIhvcNAQEFBQAwfzELMAkGA1UEBhMCVVMxEzARBgNVBAoMCkFwcGxlIEluYy4xJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MTMwMQYDVQQDDCpBcHBsZSBLZXkgU2VydmljZXMgQ2VydGlmaWNhdGlvbiBBdXRob3JpdHkwHhcNMTQwODI3MTcwMjI3WhcNMTYwODI3MTcwMjI3WjBuMQswCQYDVQQGEwJVUzETMBEGA1UECgwKQW1hem9uLmNvbTEWMBQGA1UECwwNRGlnaXRhbCBWaWRlbzEyMDAGA1UEAwwpRlBTIGZvciBBbWF6b24gSW5zdGFudCBWaWRlbyBhcHBsaWNhdGlvbnMwgZ8wDQYJKoZIhvcNAQEBBQADgY0AMIGJAoGBAKTLDDVOTIYAGQO0nwblswQ3jjz4sc9tD7dYdxTgaAekFadAJdcsiOwCtudDLunhE3q4uNMQtAh4UExvzL9pUxhnzyeuAmHOTI8vUCCcVD2mt03w98EUFXpUU82s5EauWX8rrUI07FCdWdnD3ylj/eIVdbbQhKcvkvoipiCO4fedAgMBAAGjggHoMIIB5DAdBgNVHQ4EFgQUW+PdiCeqmpoNPwdJIng5MA465MYwDAYDVR0TAQH/BAIwADAfBgNVHSMEGDAWgBRj5EdUy4VxWUYsg6zMRDFkZwMsvjCB4gYDVR0gBIHaMIHXMIHUBgkqhkiG92NkBQEwgcYwgcMGCCsGAQUFBwICMIG2DIGzUmVsaWFuY2Ugb24gdGhpcyBjZXJ0aWZpY2F0ZSBieSBhbnkgcGFydHkgYXNzdW1lcyBhY2NlcHRhbmNlIG9mIHRoZSB0aGVuIGFwcGxpY2FibGUgc3RhbmRhcmQgdGVybXMgYW5kIGNvbmRpdGlvbnMgb2YgdXNlLCBjZXJ0aWZpY2F0ZSBwb2xpY3kgYW5kIGNlcnRpZmljYXRpb24gcHJhY3RpY2Ugc3RhdGVtZW50cy4wNQYDVR0fBC4wLDAqoCigJoYkaHR0cDovL2NybC5hcHBsZS5jb20va2V5c2VydmljZXMuY3JsMA4GA1UdDwEB/wQEAwIFIDAuBgsqhkiG92NkBg0BAwEB/wQcAXA1O2DFgVbri+9ptKoYMZ/p8CQpC6dMjuxHqzA4BgsqhkiG92NkBg0BBAEB/wQmASf94c8MkzPOIrjZGeyjlFaiDcQlWfRzqMe/ZMSbmtmEEWv/xP4wDQYJKoZIhvcNAQEFBQADggEBAIKRz+hZDC2v99OCaqJY/6+L1EUJscv2hP6MC5yKSte0rkwuJUYIFbzBUlmyq39Osli5ma+5afrCgTy0Rtw3QVPeZDI47zWfBVNQrgwh+eQ9Gg1pGM6V5MXP4SVsC6MkuygPfQr4fz0WDewfBBU6V13LZr7Y0jZ2AMmrit5W+i11uvL/6oKtA6AYsdX/MWt+IgBkt2prRwxf2S2w0rp41Azzg1a7lXeTqJ5uI22NkjmsjLw0PjnjOKyc0FR96iHW2VbCa+ev1fejVcCJolgVEPd/rZNrRomKvfkEjy1hbVtoxc2W9ndvLt7fU6I5MRCFIWGEHQfK5iYyZLuaX5CmGxg='
                const certBuffer = base64ToByteArray(certBase64)
                drmController = new DrmControllerImpl(deps, {
                    keySystems: {
                        [DrmKeySystem.FAIR_PLAY_1_0]: {
                            licenseServer: {
                                serverCertificate: certBuffer.buffer,
                            },
                        },
                    },
                    licenseProvider,
                })
                drmController.setBufferingDrmInfo({
                    ...drmInfo,
                    contentProtections: [
                        {
                            keySystem: DrmKeySystem.FAIR_PLAY,
                        },
                    ],
                })
                mediaKeys.keySystem = DrmKeySystem.FAIR_PLAY_1_0
                await emitEncrypted(initData, 'cenc')

                // Same expected result as the base64 string test
                const expected =
                    'VAAAAHMAawBkADoALwAvADAAYgA1ADYAOAA5AGIAYgAtADQAMQA3ADEALQA5ADcAZQA1AC0AYwAyADgAMAAtADkAOQBmADcAYQBiAGUANAAwADAANABmAEgAAAAwAGIANQA2ADgAOQBiAGIALQA0ADEANwAxAC0AOQA3AGUANQAtAGMAMgA4ADAALQA5ADkAZgA3AGEAYgBlADQAMAAwADQAZgDZBAAAMIIE1TCCA72gAwIBAgIIFW3qWt9NdaQwDQYJKoZIhvcNAQEFBQAwfzELMAkGA1UEBhMCVVMxEzARBgNVBAoMCkFwcGxlIEluYy4xJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MTMwMQYDVQQDDCpBcHBsZSBLZXkgU2VydmljZXMgQ2VydGlmaWNhdGlvbiBBdXRob3JpdHkwHhcNMTQwODI3MTcwMjI3WhcNMTYwODI3MTcwMjI3WjBuMQswCQYDVQQGEwJVUzETMBEGA1UECgwKQW1hem9uLmNvbTEWMBQGA1UECwwNRGlnaXRhbCBWaWRlbzEyMDAGA1UEAwwpRlBTIGZvciBBbWF6b24gSW5zdGFudCBWaWRlbyBhcHBsaWNhdGlvbnMwgZ8wDQYJKoZIhvcNAQEBBQADgY0AMIGJAoGBAKTLDDVOTIYAGQO0nwblswQ3jjz4sc9tD7dYdxTgaAekFadAJdcsiOwCtudDLunhE3q4uNMQtAh4UExvzL9pUxhnzyeuAmHOTI8vUCCcVD2mt03w98EUFXpUU82s5EauWX8rrUI07FCdWdnD3ylj/eIVdbbQhKcvkvoipiCO4fedAgMBAAGjggHoMIIB5DAdBgNVHQ4EFgQUW+PdiCeqmpoNPwdJIng5MA465MYwDAYDVR0TAQH/BAIwADAfBgNVHSMEGDAWgBRj5EdUy4VxWUYsg6zMRDFkZwMsvjCB4gYDVR0gBIHaMIHXMIHUBgkqhkiG92NkBQEwgcYwgcMGCCsGAQUFBwICMIG2DIGzUmVsaWFuY2Ugb24gdGhpcyBjZXJ0aWZpY2F0ZSBieSBhbnkgcGFydHkgYXNzdW1lcyBhY2NlcHRhbmNlIG9mIHRoZSB0aGVuIGFwcGxpY2FibGUgc3RhbmRhcmQgdGVybXMgYW5kIGNvbmRpdGlvbnMgb2YgdXNlLCBjZXJ0aWZpY2F0ZSBwb2xpY3kgYW5kIGNlcnRpZmljYXRpb24gcHJhY3RpY2Ugc3RhdGVtZW50cy4wNQYDVR0fBC4wLDAqoCigJoYkaHR0cDovL2NybC5hcHBsZS5jb20va2V5c2VydmljZXMuY3JsMA4GA1UdDwEB/wQEAwIFIDAuBgsqhkiG92NkBg0BAwEB/wQcAXA1O2DFgVbri+9ptKoYMZ/p8CQpC6dMjuxHqzA4BgsqhkiG92NkBg0BBAEB/wQmASf94c8MkzPOIrjZGeyjlFaiDcQlWfRzqMe/ZMSbmtmEEWv/xP4wDQYJKoZIhvcNAQEFBQADggEBAIKRz+hZDC2v99OCaqJY/6+L1EUJscv2hP6MC5yKSte0rkwuJUYIFbzBUlmyq39Osli5ma+5afrCgTy0Rtw3QVPeZDI47zWfBVNQrgwh+eQ9Gg1pGM6V5MXP4SVsC6MkuygPfQr4fz0WDewfBBU6V13LZr7Y0jZ2AMmrit5W+i11uvL/6oKtA6AYsdX/MWt+IgBkt2prRwxf2S2w0rp41Azzg1a7lXeTqJ5uI22NkjmsjLw0PjnjOKyc0FR96iHW2VbCa+ev1fejVcCJolgVEPd/rZNrRomKvfkEjy1hbVtoxc2W9ndvLt7fU6I5MRCFIWGEHQfK5iYyZLuaX5CmGxg='
                expect(mediaKeys.createSession).toHaveBeenCalledOnceWith(
                    drmInfo.mimeType,
                    'cenc',
                    base64ToByteArray(expected)
                )
            })

            describe('and certificate data was not configured', () => {
                it('emits an error event', async () => {
                    const initData = new Uint8Array(0)
                    drmController.setBufferingDrmInfo({
                        ...drmInfo,
                        contentProtections: [
                            {
                                keySystem: DrmKeySystem.FAIR_PLAY,
                            },
                        ],
                    })
                    mediaKeys.keySystem = DrmKeySystem.FAIR_PLAY_1_0
                    await emitEncrypted(initData, 'cenc')
                    expectError('FairPlay requires certificate data')
                })
            })

            describe('with initDataTransformer', () => {
                it('uses custom transform instead of default', async () => {
                    const initData = base64ToByteArray(
                        'VAAAAHMAawBkADoALwAvADAAYgA1ADYAOAA5AGIAYgAtADQAMQA3ADEALQA5ADcAZQA1AC0AYwAyADgAMAAtADkAOQBmADcAYQBiAGUANAAwADAANABmAA=='
                    )
                    const certBase64 = 'AQID'
                    const customResult = new Uint8Array([9, 9, 9])
                    const transform = createSpy(
                        'initDataTransformer'
                    ).and.returnValue(customResult)
                    drmController = new DrmControllerImpl(deps, {
                        keySystems: {
                            [DrmKeySystem.FAIR_PLAY_1_0]: {
                                licenseServer: {
                                    serverCertificate: certBase64,
                                },
                                initDataTransformer: transform,
                            },
                        },
                        licenseProvider,
                    })
                    drmController.setBufferingDrmInfo({
                        ...drmInfo,
                        contentProtections: [
                            {
                                keySystem: DrmKeySystem.FAIR_PLAY,
                            },
                        ],
                    })
                    mediaKeys.keySystem = DrmKeySystem.FAIR_PLAY_1_0
                    await emitEncrypted(initData, 'cenc')

                    expect(transform).toHaveBeenCalledOnceWith(
                        any(Uint8Array),
                        'cenc',
                        objectContaining({ mimeType: drmInfo.mimeType })
                    )
                    expect(mediaKeys.createSession).toHaveBeenCalledOnceWith(
                        drmInfo.mimeType,
                        'cenc',
                        customResult
                    )
                })

                it('uses custom transform with BufferSource certificate', async () => {
                    const initData = base64ToByteArray(
                        'VAAAAHMAawBkADoALwAvADAAYgA1ADYAOAA5AGIAYgAtADQAMQA3ADEALQA5ADcAZQA1AC0AYwAyADgAMAAtADkAOQBmADcAYQBiAGUANAAwADAANABmAA=='
                    )
                    const certBuffer = new Uint8Array([1, 2, 3])
                    const customResult = new Uint8Array([9, 9, 9])
                    const transform = createSpy(
                        'initDataTransformer'
                    ).and.returnValue(customResult)
                    drmController = new DrmControllerImpl(deps, {
                        keySystems: {
                            [DrmKeySystem.FAIR_PLAY_1_0]: {
                                licenseServer: {
                                    serverCertificate: certBuffer.buffer,
                                },
                                initDataTransformer: transform,
                            },
                        },
                        licenseProvider,
                    })
                    drmController.setBufferingDrmInfo({
                        ...drmInfo,
                        contentProtections: [
                            {
                                keySystem: DrmKeySystem.FAIR_PLAY,
                            },
                        ],
                    })
                    mediaKeys.keySystem = DrmKeySystem.FAIR_PLAY_1_0
                    await emitEncrypted(initData, 'cenc')

                    expect(transform).toHaveBeenCalledOnceWith(
                        any(Uint8Array),
                        'cenc',
                        objectContaining({ mimeType: drmInfo.mimeType })
                    )
                    expect(mediaKeys.createSession).toHaveBeenCalledOnceWith(
                        drmInfo.mimeType,
                        'cenc',
                        customResult
                    )
                })

                it('uses custom transform with non-FairPlay key system', async () => {
                    const initData = new Uint8Array(16)
                    const customResult = new Uint8Array([7, 7, 7])
                    const transform = createSpy(
                        'initDataTransformer'
                    ).and.returnValue(customResult)
                    drmController = new DrmControllerImpl(deps, {
                        keySystems: {
                            [DrmKeySystem.WIDEVINE]: {
                                licenseServer: {},
                                initDataTransformer: transform,
                            },
                        },
                        licenseProvider,
                    })
                    drmController.setBufferingDrmInfo(drmInfo)
                    await emitEncrypted(initData)

                    expect(transform).toHaveBeenCalledOnceWith(
                        any(Uint8Array),
                        'cenc',
                        objectContaining({ mimeType: drmInfo.mimeType })
                    )
                    expect(mediaKeys.createSession).toHaveBeenCalledOnceWith(
                        drmInfo.mimeType,
                        'cenc',
                        customResult
                    )
                })

                it('uses default createFairPlaySessionInitData when initDataTransformer is not set', async () => {
                    const initData = base64ToByteArray(
                        'VAAAAHMAawBkADoALwAvADAAYgA1ADYAOAA5AGIAYgAtADQAMQA3ADEALQA5ADcAZQA1AC0AYwAyADgAMAAtADkAOQBmADcAYQBiAGUANAAwADAANABmAA=='
                    )
                    const certBase64 =
                        'MIIE1TCCA72gAwIBAgIIFW3qWt9NdaQwDQYJKoZIhvcNAQEFBQAwfzELMAkGA1UEBhMCVVMxEzARBgNVBAoMCkFwcGxlIEluYy4xJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MTMwMQYDVQQDDCpBcHBsZSBLZXkgU2VydmljZXMgQ2VydGlmaWNhdGlvbiBBdXRob3JpdHkwHhcNMTQwODI3MTcwMjI3WhcNMTYwODI3MTcwMjI3WjBuMQswCQYDVQQGEwJVUzETMBEGA1UECgwKQW1hem9uLmNvbTEWMBQGA1UECwwNRGlnaXRhbCBWaWRlbzEyMDAGA1UEAwwpRlBTIGZvciBBbWF6b24gSW5zdGFudCBWaWRlbyBhcHBsaWNhdGlvbnMwgZ8wDQYJKoZIhvcNAQEBBQADgY0AMIGJAoGBAKTLDDVOTIYAGQO0nwblswQ3jjz4sc9tD7dYdxTgaAekFadAJdcsiOwCtudDLunhE3q4uNMQtAh4UExvzL9pUxhnzyeuAmHOTI8vUCCcVD2mt03w98EUFXpUU82s5EauWX8rrUI07FCdWdnD3ylj/eIVdbbQhKcvkvoipiCO4fedAgMBAAGjggHoMIIB5DAdBgNVHQ4EFgQUW+PdiCeqmpoNPwdJIng5MA465MYwDAYDVR0TAQH/BAIwADAfBgNVHSMEGDAWgBRj5EdUy4VxWUYsg6zMRDFkZwMsvjCB4gYDVR0gBIHaMIHXMIHUBgkqhkiG92NkBQEwgcYwgcMGCCsGAQUFBwICMIG2DIGzUmVsaWFuY2Ugb24gdGhpcyBjZXJ0aWZpY2F0ZSBieSBhbnkgcGFydHkgYXNzdW1lcyBhY2NlcHRhbmNlIG9mIHRoZSB0aGVuIGFwcGxpY2FibGUgc3RhbmRhcmQgdGVybXMgYW5kIGNvbmRpdGlvbnMgb2YgdXNlLCBjZXJ0aWZpY2F0ZSBwb2xpY3kgYW5kIGNlcnRpZmljYXRpb24gcHJhY3RpY2Ugc3RhdGVtZW50cy4wNQYDVR0fBC4wLDAqoCigJoYkaHR0cDovL2NybC5hcHBsZS5jb20va2V5c2VydmljZXMuY3JsMA4GA1UdDwEB/wQEAwIFIDAuBgsqhkiG92NkBg0BAwEB/wQcAXA1O2DFgVbri+9ptKoYMZ/p8CQpC6dMjuxHqzA4BgsqhkiG92NkBg0BBAEB/wQmASf94c8MkzPOIrjZGeyjlFaiDcQlWfRzqMe/ZMSbmtmEEWv/xP4wDQYJKoZIhvcNAQEFBQADggEBAIKRz+hZDC2v99OCaqJY/6+L1EUJscv2hP6MC5yKSte0rkwuJUYIFbzBUlmyq39Osli5ma+5afrCgTy0Rtw3QVPeZDI47zWfBVNQrgwh+eQ9Gg1pGM6V5MXP4SVsC6MkuygPfQr4fz0WDewfBBU6V13LZr7Y0jZ2AMmrit5W+i11uvL/6oKtA6AYsdX/MWt+IgBkt2prRwxf2S2w0rp41Azzg1a7lXeTqJ5uI22NkjmsjLw0PjnjOKyc0FR96iHW2VbCa+ev1fejVcCJolgVEPd/rZNrRomKvfkEjy1hbVtoxc2W9ndvLt7fU6I5MRCFIWGEHQfK5iYyZLuaX5CmGxg='
                    drmController = new DrmControllerImpl(deps, {
                        keySystems: {
                            [DrmKeySystem.FAIR_PLAY_1_0]: {
                                licenseServer: {
                                    serverCertificate: certBase64,
                                },
                            },
                        },
                        licenseProvider,
                    })
                    drmController.setBufferingDrmInfo({
                        ...drmInfo,
                        contentProtections: [
                            {
                                keySystem: DrmKeySystem.FAIR_PLAY,
                            },
                        ],
                    })
                    mediaKeys.keySystem = DrmKeySystem.FAIR_PLAY_1_0
                    await emitEncrypted(initData, 'cenc')

                    // Without transform, the existing expected output (UUID-only contentId) is used
                    const expected =
                        'VAAAAHMAawBkADoALwAvADAAYgA1ADYAOAA5AGIAYgAtADQAMQA3ADEALQA5ADcAZQA1AC0AYwAyADgAMAAtADkAOQBmADcAYQBiAGUANAAwADAANABmAEgAAAAwAGIANQA2ADgAOQBiAGIALQA0ADEANwAxAC0AOQA3AGUANQAtAGMAMgA4ADAALQA5ADkAZgA3AGEAYgBlADQAMAAwADQAZgDZBAAAMIIE1TCCA72gAwIBAgIIFW3qWt9NdaQwDQYJKoZIhvcNAQEFBQAwfzELMAkGA1UEBhMCVVMxEzARBgNVBAoMCkFwcGxlIEluYy4xJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MTMwMQYDVQQDDCpBcHBsZSBLZXkgU2VydmljZXMgQ2VydGlmaWNhdGlvbiBBdXRob3JpdHkwHhcNMTQwODI3MTcwMjI3WhcNMTYwODI3MTcwMjI3WjBuMQswCQYDVQQGEwJVUzETMBEGA1UECgwKQW1hem9uLmNvbTEWMBQGA1UECwwNRGlnaXRhbCBWaWRlbzEyMDAGA1UEAwwpRlBTIGZvciBBbWF6b24gSW5zdGFudCBWaWRlbyBhcHBsaWNhdGlvbnMwgZ8wDQYJKoZIhvcNAQEBBQADgY0AMIGJAoGBAKTLDDVOTIYAGQO0nwblswQ3jjz4sc9tD7dYdxTgaAekFadAJdcsiOwCtudDLunhE3q4uNMQtAh4UExvzL9pUxhnzyeuAmHOTI8vUCCcVD2mt03w98EUFXpUU82s5EauWX8rrUI07FCdWdnD3ylj/eIVdbbQhKcvkvoipiCO4fedAgMBAAGjggHoMIIB5DAdBgNVHQ4EFgQUW+PdiCeqmpoNPwdJIng5MA465MYwDAYDVR0TAQH/BAIwADAfBgNVHSMEGDAWgBRj5EdUy4VxWUYsg6zMRDFkZwMsvjCB4gYDVR0gBIHaMIHXMIHUBgkqhkiG92NkBQEwgcYwgcMGCCsGAQUFBwICMIG2DIGzUmVsaWFuY2Ugb24gdGhpcyBjZXJ0aWZpY2F0ZSBieSBhbnkgcGFydHkgYXNzdW1lcyBhY2NlcHRhbmNlIG9mIHRoZSB0aGVuIGFwcGxpY2FibGUgc3RhbmRhcmQgdGVybXMgYW5kIGNvbmRpdGlvbnMgb2YgdXNlLCBjZXJ0aWZpY2F0ZSBwb2xpY3kgYW5kIGNlcnRpZmljYXRpb24gcHJhY3RpY2Ugc3RhdGVtZW50cy4wNQYDVR0fBC4wLDAqoCigJoYkaHR0cDovL2NybC5hcHBsZS5jb20va2V5c2VydmljZXMuY3JsMA4GA1UdDwEB/wQEAwIFIDAuBgsqhkiG92NkBg0BAwEB/wQcAXA1O2DFgVbri+9ptKoYMZ/p8CQpC6dMjuxHqzA4BgsqhkiG92NkBg0BBAEB/wQmASf94c8MkzPOIrjZGeyjlFaiDcQlWfRzqMe/ZMSbmtmEEWv/xP4wDQYJKoZIhvcNAQEFBQADggEBAIKRz+hZDC2v99OCaqJY/6+L1EUJscv2hP6MC5yKSte0rkwuJUYIFbzBUlmyq39Osli5ma+5afrCgTy0Rtw3QVPeZDI47zWfBVNQrgwh+eQ9Gg1pGM6V5MXP4SVsC6MkuygPfQr4fz0WDewfBBU6V13LZr7Y0jZ2AMmrit5W+i11uvL/6oKtA6AYsdX/MWt+IgBkt2prRwxf2S2w0rp41Azzg1a7lXeTqJ5uI22NkjmsjLw0PjnjOKyc0FR96iHW2VbCa+ev1fejVcCJolgVEPd/rZNrRomKvfkEjy1hbVtoxc2W9ndvLt7fU6I5MRCFIWGEHQfK5iYyZLuaX5CmGxg='
                    expect(mediaKeys.createSession).toHaveBeenCalledOnceWith(
                        drmInfo.mimeType,
                        'cenc',
                        base64ToByteArray(expected)
                    )
                })
            })
        })

        describe('when keySystem is not FAIR_PLAY_1_0', () => {
            it('sets the server certificate on media keys from base64 string', async () => {
                const initData = new Uint8Array(16)
                const certBase64 = 'AQID' // base64 for [1, 2, 3]
                drmController = new DrmControllerImpl(deps, {
                    keySystems: {
                        [DrmKeySystem.WIDEVINE]: {
                            licenseServer: {
                                serverCertificate: certBase64,
                            },
                        },
                    },
                    licenseProvider,
                })
                drmController.setBufferingDrmInfo(drmInfo)
                await emitEncrypted(initData)
                expect(mediaKeys.setServerCertificate).toHaveBeenCalledOnceWith(
                    base64ToByteArray(certBase64)
                )
                expect(mediaKeys.createSession).toHaveBeenCalledOnceWith(
                    drmInfo.mimeType,
                    'cenc',
                    initData
                )
            })

            it('sets the server certificate on media keys from ArrayBuffer', async () => {
                const initData = new Uint8Array(16)
                const certBuffer = new Uint8Array([1, 2, 3]).buffer
                drmController = new DrmControllerImpl(deps, {
                    keySystems: {
                        [DrmKeySystem.WIDEVINE]: {
                            licenseServer: {
                                serverCertificate: certBuffer,
                            },
                        },
                    },
                    licenseProvider,
                })
                drmController.setBufferingDrmInfo(drmInfo)
                await emitEncrypted(initData)
                expect(mediaKeys.setServerCertificate).toHaveBeenCalledOnceWith(
                    new Uint8Array([1, 2, 3])
                )
            })
        })
    })

    describe('Widevine service certificate', () => {
        const certificateRequest = new Uint8Array([0x08, 0x04]).buffer
        const certificateA = new Uint8Array([7, 7, 7]).buffer
        const certificateB = new Uint8Array([6, 6, 6]).buffer
        const license = new Uint8Array([9]).buffer
        const urlA = 'https://license.example/a'
        const urlB = 'https://license.example/b'
        let licenseServer: LicenseServerOptions

        /** A controller (a player) whose license server is `licenseServer`. */
        function createController(): DrmControllerImpl {
            const controller = new DrmControllerImpl(deps, {
                keySystems: {
                    [DrmKeySystem.WIDEVINE]: {
                        licenseServer: () => licenseServer,
                    },
                },
                licenseProvider,
            })
            errorSpy = createEventSpy(controller, 'error')
            controller.setBufferingDrmInfo(drmInfo)
            return controller
        }

        /** License servers answer certificate requests with their certificate. */
        function answerCertificateRequests(): void {
            licenseProvider.and.callFake((_keySystem, options, challenge) =>
                Promise.resolve(
                    new Uint8Array(challenge).length === 2
                        ? options.url === urlB
                            ? certificateB
                            : certificateA
                        : license
                )
            )
        }

        function certificateRequests(): number {
            return licenseProvider.calls
                .all()
                .filter(({ args }) => new Uint8Array(args[2]).length === 2)
                .length
        }

        /** Starts a session and has its CDM ask for the certificate. */
        async function startSession(index: number): Promise<void> {
            await emitEncrypted(new Uint8Array([index + 1]))
            await emitMessage(index, certificateRequest)
        }

        beforeEach(() => {
            clearServiceCertificateCache()
            licenseServer = { url: urlA }
            answerCertificateRequests()
            drmController.dispose()
            drmController = createController()
        })

        afterEach(() => clearServiceCertificateCache())

        it("answers the CDM's request with the service's certificate", async () => {
            await startSession(0)

            expect(licenseProvider).toHaveBeenCalledOnceWith(
                DrmKeySystem.WIDEVINE,
                { url: urlA },
                certificateRequest
            )
            expect(getSession(0).update).toHaveBeenCalledOnceWith(certificateA)
            expect(mediaKeys.setServerCertificate).not.toHaveBeenCalled()
        })

        it("answers the service's later sessions without a request", async () => {
            await startSession(0)
            await startSession(1)

            expect(getSession(1).update).toHaveBeenCalledOnceWith(certificateA)
            expect(certificateRequests()).toBe(1)
        })

        it('makes one request for concurrent sessions', async () => {
            for (const byte of [1, 2, 3]) {
                await emitEncrypted(new Uint8Array([byte]))
            }
            for (const index of [0, 1, 2]) {
                getSession(index).dispatch('message', {
                    message: certificateRequest,
                })
            }
            await flushPromises()

            for (const index of [0, 1, 2]) {
                expect(getSession(index).update).toHaveBeenCalledOnceWith(
                    certificateA
                )
            }
            expect(certificateRequests()).toBe(1)
        })

        it("answers another player's sessions for the service", async () => {
            await startSession(0)
            drmController.dispose()

            drmController = createController()
            await startSession(1)

            expect(getSession(1).update).toHaveBeenCalledOnceWith(certificateA)
            expect(certificateRequests()).toBe(1)
        })

        it('keys a custom provider by serviceCertificateKey', async () => {
            licenseServer = { serviceCertificateKey: 'dmls' }
            await startSession(0)
            await startSession(1)

            expect(getSession(1).update).toHaveBeenCalledOnceWith(certificateA)
            expect(certificateRequests()).toBe(1)
        })

        it("answers each service's sessions with its own certificate", async () => {
            await startSession(0)
            licenseServer = { url: urlB }
            await startSession(1)
            licenseServer = { url: urlA }
            await startSession(2)

            expect(getSession(1).update).toHaveBeenCalledOnceWith(certificateB)
            expect(getSession(2).update).toHaveBeenCalledOnceWith(certificateA)
            expect(certificateRequests()).toBe(2)
        })

        it("sends an unidentified service's requests to it", async () => {
            licenseServer = {}
            await startSession(0)
            await startSession(1)

            expect(getSession(1).update).toHaveBeenCalledOnceWith(certificateA)
            expect(certificateRequests()).toBe(2)
        })

        it('sends every request to the service when sharing is opted out', async () => {
            licenseServer = { url: urlA, shareServiceCertificate: false }
            await startSession(0)
            await startSession(1)

            expect(getSession(1).update).toHaveBeenCalledOnceWith(certificateA)
            expect(certificateRequests()).toBe(2)
            expect(
                getCachedServiceCertificate(`${DrmKeySystem.WIDEVINE} ${urlA}`)
            ).toBeNull()
        })

        it('treats it as key setup, not a license exchange', async () => {
            const spans = createEventSpy(drmController, 'loadSpanMeasured')
            await startSession(0)
            expect(spans).not.toHaveBeenCalled()

            await emitMessage(0, new Uint8Array([1, 2, 3]).buffer)
            expect(spans.calls.allArgs().map(([e]) => e.kind)).toEqual([
                'keySetup',
                'license',
            ])
        })

        it('drops the certificate when a license request using it fails', async () => {
            await startSession(0)
            licenseProvider.and.rejectWith(new Error('license denied'))
            await emitMessage(0, new Uint8Array([1, 2, 3]).buffer)
            expectError('license denied')

            answerCertificateRequests()
            await startSession(1)
            expect(certificateRequests()).toBe(2)
        })

        it("keeps the cache when an unshared session's license fails", async () => {
            await startSession(0)
            licenseServer = {}
            await startSession(1)
            licenseProvider.and.rejectWith(new Error('license denied'))
            await emitMessage(1, new Uint8Array([1, 2, 3]).buffer)
            expectError('license denied')

            answerCertificateRequests()
            licenseServer = { url: urlA }
            await startSession(2)
            expect(certificateRequests()).toBe(2)
        })

        it('reports a failed certificate request and asks again next time', async () => {
            licenseProvider.and.rejectWith(new Error('no certificate'))
            await startSession(0)
            expectError('no certificate')
            expect(getSession(0).update).not.toHaveBeenCalled()

            answerCertificateRequests()
            await startSession(1)
            expect(getSession(1).update).toHaveBeenCalledOnceWith(certificateA)
        })

        it('does not answer a disposed session', async () => {
            await emitEncrypted(new Uint8Array([1]))
            getSession(0).disposed = true
            await emitMessage(0, certificateRequest)
            expect(getSession(0).update).not.toHaveBeenCalled()
        })

        it('does not answer after the controller is disposed', async () => {
            let resolveCertificate!: (value: ArrayBuffer) => void
            licenseProvider.and.returnValue(
                new Promise((resolve) => (resolveCertificate = resolve))
            )
            await emitEncrypted(new Uint8Array([1]))
            getSession(0).dispatch('message', { message: certificateRequest })
            await flushPromises()
            drmController.dispose()
            resolveCertificate(certificateA)
            await flushPromises()

            expect(getSession(0).update).not.toHaveBeenCalled()
        })

        it('sends a license request, and other key systems, to the server', async () => {
            await emitEncrypted(new Uint8Array([1]))
            await emitMessage(0, new Uint8Array([0x08, 0x01, 0x12]).buffer)
            expect(getSession(0).update).toHaveBeenCalledOnceWith(license)

            mediaKeys.keySystem = DrmKeySystem.PLAY_READY
            drmController.dispose()
            drmController = new DrmControllerImpl(deps, {
                keySystems: {
                    [DrmKeySystem.PLAY_READY]: { licenseServer: { url: urlA } },
                },
                licenseProvider,
            })
            errorSpy = createEventSpy(drmController, 'error')
            drmController.setBufferingDrmInfo(drmInfo)
            await startSession(1)
            await startSession(2)
            expect(certificateRequests()).toBe(2)
        })
    })

    describe('isSupported', () => {
        it('resolves to true if key access can be created from the given DrmInfo', async () => {
            // Suite setup resolves key system access
            await expectAsync(
                drmController.isSupported(drmInfo)
            ).toBeResolvedTo({
                supported: true,
                persistentState: false,
            })
            expect(commonEme.requestMediaKeySystemAccess).toHaveBeenCalledTimes(
                1
            )
        })

        it('resolves to false if key access cannot be created from the given DrmInfo', async () => {
            // Keep as separate test to reset memoization
            commonEme.requestMediaKeySystemAccess.and.rejectWith(
                new Error('not supported')
            )
            await expectAsync(
                drmController.isSupported(drmInfo)
            ).toBeResolvedTo({
                supported: false,
                persistentState: false,
            })
            expect(getKeySystemsRequested()).toEqual([
                DrmKeySystem.WIDEVINE,
                DrmKeySystem.PLAY_READY,
            ])
        })

        it('does not log a support result after disposal', async () => {
            // A memoized probe still in flight when the controller is disposed
            // must resolve inertly without logging its result post-teardown.
            let resolveAccess: (
                a: MockCommonMediaKeySystemAccess
            ) => void = () => {}
            commonEme.requestMediaKeySystemAccess.and.returnValue(
                new Promise<MockCommonMediaKeySystemAccess>((resolve) => {
                    resolveAccess = resolve
                })
            )
            const supported = drmController.isSupported(drmInfo)
            drmController.dispose()
            resolveAccess(access)
            await expectAsync(supported).toBeResolvedTo({
                supported: false,
                persistentState: false,
            })
        })
    })

    describe('isEmeSupported', () => {
        it('returns true if commonEme dependency is provided', () => {
            expect(drmController.isEmeSupported()).toBeTrue()
            drmController = new DrmControllerImpl(
                {
                    ...deps,
                    commonEme: null,
                },
                { licenseProvider }
            )
            expect(drmController.isEmeSupported()).toBeFalse()
        })
    })

    describe('excessive sessions', () => {
        it('warns once when the open session count exceeds the threshold', async () => {
            drmController.setBufferingDrmInfo(drmInfo)
            // Distinct init data per event so each opens its own session.
            for (let i = 0; i < EXCESSIVE_SESSION_COUNT; i++) {
                await emitEncrypted(new Uint8Array([i]))
            }
            expect(drmController.activeSessions).toBe(EXCESSIVE_SESSION_COUNT)
            expect(logger.value.warn).not.toHaveBeenCalled()

            // Crossing the threshold warns.
            await emitEncrypted(new Uint8Array([EXCESSIVE_SESSION_COUNT]))
            expect(drmController.activeSessions).toBe(
                EXCESSIVE_SESSION_COUNT + 1
            )
            expect(logger.value.warn).toHaveBeenCalledTimes(1)

            // Further sessions past the threshold don't re-warn.
            await emitEncrypted(new Uint8Array([EXCESSIVE_SESSION_COUNT + 1]))
            expect(logger.value.warn).toHaveBeenCalledTimes(1)
        })
    })

    describe('closeSessions', () => {
        it('clears active sessions', async () => {
            const sessionCloseSpy = createEventSpy(
                drmController,
                'sessionClose'
            )
            expect(drmController.activeSessions).toBe(0)
            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted()
            expect(drmController.activeSessions).toBe(1)
            drmController.closeSessions()
            await flushPromises()
            expect(drmController.activeSessions).toBe(0)
            expect(activeSessions).toBe(0)
            expect(sessionCloseSpy).toHaveBeenCalledTimes(1)
        })
    })

    describe('reset', () => {
        it('clears error state', async () => {
            // Trigger error by making license provider fail
            licenseProvider.and.rejectWith(new Error('test error'))
            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted()
            await emitMessage()

            expect(drmController.error).not.toBeNull()
            errorSpy.calls.reset() // Reset error spy to avoid afterEach failure

            drmController.reset()
            expect(drmController.error).toBeNull()
        })

        it('emits reset event', async () => {
            const resetSpy = jasmine.createSpy('reset')
            drmController.on('reset', resetSpy)

            // Trigger error by making license provider fail
            licenseProvider.and.rejectWith(new Error('test error'))
            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted()
            await emitMessage()
            await flushPromises()
            errorSpy.calls.reset() // Reset error spy to avoid afterEach failure

            drmController.reset()

            expect(resetSpy).toHaveBeenCalledOnceWith({})
        })

        describe('when media is in a decoding error state', () => {
            it('does not attempt to retry license request', async () => {
                // Set up error state by making license provider fail
                licenseProvider.and.rejectWith(new Error('license failed'))
                drmController.setBufferingDrmInfo(drmInfo)
                await emitEncrypted()

                // Trigger message to create pending message props
                await emitMessage()
                await flushPromises()
                expectError('license failed')

                // Set media to decoding error state
                const decodingError = new MockMediaError()
                decodingError.code = ReportableMediaError.MEDIA_ERR_DECODE
                media.error = decodingError

                // Reset should not retry license request
                licenseProvider.calls.reset()
                drmController.reset()
                await flushPromises()

                expect(licenseProvider).not.toHaveBeenCalled()
            })
        })

        describe('when media is not in a decoding error state', () => {
            it('retries license request', async () => {
                // Set up error state by making license provider fail initially
                licenseProvider.and.rejectWith(new Error('license failed'))
                drmController.setBufferingDrmInfo(drmInfo)
                await emitEncrypted()

                // Trigger message to create pending message props
                await emitMessage()
                expectError('license failed')

                // Media is not in error state (error is null)
                media.error = null

                // Make license provider succeed on retry
                licenseProvider.and.resolveTo(new Uint8Array([1, 2, 3]).buffer)
                licenseProvider.calls.reset()

                // Reset should retry license request
                drmController.reset()
                await flushPromises()

                expect(licenseProvider).toHaveBeenCalledTimes(1)
            })
        })
    })

    describe('configure', () => {
        it('overrides base options provided from the constructor', () => {
            drmController = new DrmControllerImpl(deps, {
                keySystems: {
                    [DrmKeySystem.WIDEVINE]: {
                        priority: 1,
                        audio: { robustness: DrmRobustness.SW_SECURE_CRYPTO },
                    },
                },
                licenseProvider,
            })

            drmController.configure({
                keySystems: {
                    [DrmKeySystem.WIDEVINE]: {
                        priority: 2,
                        video: { robustness: DrmRobustness.HW_SECURE_DECODE },
                    },
                    [DrmKeySystem.PLAY_READY]: {
                        priority: 3,
                    },
                },
            })

            // Verify the configuration was merged correctly by checking key system priority sorting
            drmController.setBufferingDrmInfo({
                ...drmInfo,
                contentProtections: [
                    { keySystem: DrmKeySystem.WIDEVINE },
                    { keySystem: DrmKeySystem.PLAY_READY },
                ],
            })

            commonEme.requestMediaKeySystemAccess.and.callFake((keySystem) => {
                return keySystem === DrmKeySystem.PLAY_READY
                    ? Promise.resolve(access)
                    : Promise.reject(new Error('not supported'))
            })

            drmController.initializeForPlayback({
                ...drmInfo,
                contentProtections: [
                    { keySystem: DrmKeySystem.WIDEVINE, pssh: '123' },
                    { keySystem: DrmKeySystem.PLAY_READY, pssh: '456' },
                ],
            })

            // PLAY_READY should be tried first due to higher priority (3 > 2)
            expect(getKeySystemsRequested()[0]).toBe(DrmKeySystem.PLAY_READY)
        })

        it('merges keySystems with base options', () => {
            drmController = new DrmControllerImpl(deps, {
                keySystems: {
                    [DrmKeySystem.WIDEVINE]: {
                        priority: 1,
                        audio: { robustness: DrmRobustness.SW_SECURE_CRYPTO },
                    },
                },
                licenseProvider,
            })

            drmController.configure({
                keySystems: {
                    [DrmKeySystem.PLAY_READY]: {
                        priority: 2,
                    },
                },
            })

            // Both key systems should be available after merge
            drmController.setBufferingDrmInfo({
                ...drmInfo,
                contentProtections: [
                    { keySystem: DrmKeySystem.WIDEVINE },
                    { keySystem: DrmKeySystem.PLAY_READY },
                ],
            })

            commonEme.requestMediaKeySystemAccess.and.rejectWith(
                new Error('not supported')
            )

            drmController.initializeForPlayback({
                ...drmInfo,
                contentProtections: [
                    { keySystem: DrmKeySystem.WIDEVINE, pssh: '123' },
                    { keySystem: DrmKeySystem.PLAY_READY, pssh: '456' },
                ],
            })

            // Both key systems should be attempted
            expect(getKeySystemsRequested()).toEqual([
                DrmKeySystem.PLAY_READY, // higher priority
            ])
        })
    })

    describe('wildcard key system configuration', () => {
        it('uses * as wildcard for key system configuration', async () => {
            drmController = new DrmControllerImpl(deps, {
                keySystems: {
                    '*': {
                        audio: { robustness: DrmRobustness.HW_SECURE_CRYPTO },
                        video: { robustness: DrmRobustness.HW_SECURE_DECODE },
                    },
                },
                licenseProvider,
            })

            drmController.setBufferingDrmInfo({
                ...drmInfo,
                contentType: 'audio',
                mimeType: 'audio/mp4',
            })

            await emitEncrypted()

            expect(commonEme.requestMediaKeySystemAccess).toHaveBeenCalledWith(
                DrmKeySystem.WIDEVINE,
                [
                    {
                        initDataTypes: ['cenc'],
                        audioCapabilities: [
                            {
                                contentType: 'audio/mp4',
                                encryptionScheme: 'cenc',
                                robustness: DrmRobustness.HW_SECURE_CRYPTO,
                            },
                        ],
                    },
                ]
            )
        })

        it('prefers specific key system configuration over wildcard', async () => {
            drmController = new DrmControllerImpl(deps, {
                keySystems: {
                    '*': {
                        audio: { robustness: DrmRobustness.SW_SECURE_CRYPTO },
                    },
                    [DrmKeySystem.WIDEVINE]: {
                        audio: { robustness: DrmRobustness.HW_SECURE_DECODE },
                    },
                },
                licenseProvider,
            })

            drmController.setBufferingDrmInfo({
                ...drmInfo,
                contentType: 'audio',
                mimeType: 'audio/mp4',
            })

            await emitEncrypted()

            expect(commonEme.requestMediaKeySystemAccess).toHaveBeenCalledWith(
                DrmKeySystem.WIDEVINE,
                [
                    {
                        initDataTypes: ['cenc'],
                        audioCapabilities: [
                            {
                                contentType: 'audio/mp4',
                                encryptionScheme: 'cenc',
                                robustness: DrmRobustness.HW_SECURE_DECODE, // specific config used
                            },
                        ],
                    },
                ]
            )
        })
    })

    describe('ChromeOS verified media path', () => {
        // ChromeOS only enables the verified media path (VMP) when a video
        // capability is present, so audio-only content must advertise a dummy
        // avc1 video capability alongside its audio capability.
        const chromeOsUserAgent =
            'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Safari/537.36'
        const chromeUserAgent =
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Safari/537.36'

        it('adds avc1 video capabilities for audio content on ChromeOS', async () => {
            setUserAgent(chromeOsUserAgent)
            drmController.setBufferingDrmInfo({
                ...drmInfo,
                contentType: 'audio',
                mimeType: 'audio/mp4',
            })
            await emitEncrypted()
            expect(
                commonEme.requestMediaKeySystemAccess
            ).toHaveBeenCalledOnceWith(DrmKeySystem.WIDEVINE, [
                {
                    initDataTypes: ['cenc'],
                    audioCapabilities: [
                        {
                            contentType: 'audio/mp4',
                            encryptionScheme: 'cenc',
                            robustness: DrmRobustness.SW_SECURE_CRYPTO,
                        },
                    ],
                    videoCapabilities: [
                        {
                            contentType: 'video/mp4; codecs="avc1.4d401f"',
                            robustness: DrmRobustness.SW_SECURE_DECODE,
                        },
                    ],
                },
            ])
        })

        it('does not add video capabilities for audio content off ChromeOS', async () => {
            setUserAgent(chromeUserAgent)
            drmController.setBufferingDrmInfo({
                ...drmInfo,
                contentType: 'audio',
                mimeType: 'audio/mp4',
            })
            await emitEncrypted()
            const config =
                commonEme.requestMediaKeySystemAccess.calls.mostRecent()
                    .args[1][0]
            expect(config.videoCapabilities).toBeUndefined()
        })

        it('does not alter video content capabilities on ChromeOS', async () => {
            setUserAgent(chromeOsUserAgent)
            drmController.setBufferingDrmInfo({
                ...drmInfo,
                contentType: 'video',
                mimeType: 'video/mp4',
            })
            await emitEncrypted()
            const config =
                commonEme.requestMediaKeySystemAccess.calls.mostRecent()
                    .args[1][0]
            expect(config.videoCapabilities).toEqual([
                {
                    contentType: 'video/mp4',
                    encryptionScheme: 'cenc',
                    robustness: DrmRobustness.SW_SECURE_CRYPTO,
                },
            ])
            expect(config.audioCapabilities).toBeUndefined()
        })
    })

    describe('when a session has been created', () => {
        beforeEach(async () => {
            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted()
        })

        it('clears media keys from the element', async () => {
            drmController.dispose()
            await flushPromises()
            expect(mediaKeys.clearFromElement).toHaveBeenCalledOnceWith(media)
        })

        it('closes all sessions', async () => {
            await emitEncrypted(new Uint8Array([1, 2, 3]))
            await emitEncrypted(new Uint8Array([4, 5, 6]))

            expect(drmController.activeSessions).toBe(3)
            drmController.dispose()
            await flushPromises()
            expect(drmController.activeSessions).toBe(0)
            expect(activeSessions).toBe(0)
        })
    })

    describe('dispose', () => {
        it('removes handlers', () => {
            drmController.on('error', () => {})
            expect(drmController.hasAnyListeners()).toBeTrue()
            drmController.dispose()
            expect(drmController.hasAnyListeners()).toBeFalse()
        })
    })

    describe('licenseProvider fallback', () => {
        it('uses defaultLicenseProvider when no licenseProvider is provided', async () => {
            // Create controller without licenseProvider to test fallback
            drmController = new DrmControllerImpl(deps, {})
            errorSpy = createEventSpy(drmController, 'error')

            drmController.setBufferingDrmInfo(drmInfo)
            await emitEncrypted()
            await emitMessage()

            // Should use default license provider which will fail due to missing URL
            expectError(
                'Missing licenseServer url in DRM configuration for keySystem: com.widevine.alpha'
            )
        })
    })
})
