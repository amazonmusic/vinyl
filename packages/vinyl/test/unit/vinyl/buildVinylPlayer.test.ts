/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    buildVinylPlayer,
    createVinylFactories,
    dashTracks,
    type DashTrackLoadOptions,
    hlsTracks,
    type HlsTrackLoadOptions,
    PlaybackSourceImpl,
    type SourceObjectTrackLoadOptions,
    type SourceTrackLoadOptions,
    transmuxing,
    type VinylDeps,
    type VinylFeature,
    VinylPlayer,
    VinylPlayerBuilder,
} from '@amazon/vinyl'
import { createMockVinylDependencies } from '@amazon/vinyl/vinylTestUtil'
import { createContainer, externalDependencies } from '@amazon/vinyl-di'
import { createTransmuxer } from '@amazon/vinyl-transmux'
import { ValidationError } from '@amazon/vinyl-util'
import {
    expectTypeStrictlyEquals,
    MockHTMLAudioElement,
} from '@amazon/vinyl-util/browserTestUtil'
import any = jasmine.any
import createSpy = jasmine.createSpy

describe('buildVinylPlayer', () => {
    const options = () => ({ media: new MockHTMLAudioElement() })

    /** The track types the factories' trackFactory accepts. */
    function trackTypes(factories: { trackFactory: unknown }): string[] {
        const container = createContainer(factories as any)
        const trackFactory = container.dependencies.trackFactory
        const types = ['src', 'srcObject', 'dash', 'hls'].filter((type) => {
            try {
                trackFactory.validate({ type, uri: 'https://example.com/a' })
                return true
            } catch (error) {
                // An unknown type fails the type check; a known one passes it
                // (and may fail its own validation).
                return !(
                    error instanceof ValidationError &&
                    error.message.includes(`but was: "${type}"`)
                )
            }
        })
        container.dispose()
        return types
    }

    it('starts a builder', () => {
        expect(buildVinylPlayer(options())).toBeInstanceOf(VinylPlayerBuilder)
    })

    it('includes only the src and srcObject track types by default', () => {
        const factories = buildVinylPlayer(options()).factories()
        expect(trackTypes(factories)).toEqual(['src', 'srcObject'])
        expect('createDashFactories' in factories).toBeFalse()
        expect('createHlsFactories' in factories).toBeFalse()
        expect('transmuxerFactory' in factories).toBeFalse()
    })

    it('includes the dash track type', () => {
        const factories = buildVinylPlayer(options())
            .with(dashTracks)
            .factories()
        expect(trackTypes(factories)).toEqual(['src', 'srcObject', 'dash'])
        expect(factories.createDashFactories).toEqual(any(Function))
        expect('createHlsFactories' in factories).toBeFalse()
    })

    it('includes the hls track type, without a transmuxer', () => {
        const factories = buildVinylPlayer(options())
            .with(hlsTracks)
            .factories()
        expect(trackTypes(factories)).toEqual(['src', 'srcObject', 'hls'])
        expect(factories.createHlsFactories).toEqual(any(Function))
        expect('transmuxerFactory' in factories).toBeFalse()
    })

    it('includes the transmuxer', () => {
        const factories = buildVinylPlayer(options())
            .with(hlsTracks)
            .with(transmuxing)
            .factories()
        const container = createContainer(factories)
        expect(container.dependencies.transmuxerFactory).toBe(createTransmuxer)
        container.dispose()
    })

    it('includes the same dependencies as createVinylFactories with every feature', () => {
        const built = buildVinylPlayer(options())
            .with(dashTracks)
            .with(hlsTracks)
            .with(transmuxing)
            .factories()
        const full = createVinylFactories(options())
        expect(Object.keys(built).sort()).toEqual(Object.keys(full).sort())
        expect(trackTypes(built)).toEqual(trackTypes(full))
    })

    it('is immutable', () => {
        const builder = buildVinylPlayer(options())
        const withDash = builder.with(dashTracks)
        expect(withDash).not.toBe(builder)
        expect(trackTypes(builder.factories())).toEqual(['src', 'srcObject'])
    })

    it("merges each feature's factories over the earlier ones", () => {
        const first = { factories: () => ({ value: () => 1 }) }
        const second = { factories: () => ({ value: () => 2 }) }
        const container = createContainer(
            buildVinylPlayer(options()).with(first).with(second).factories()
        )
        expect(container.dependencies.value).toBe(2)
        container.dispose()
    })

    it('gives feature factories the dependency options', () => {
        const factories = createSpy('factories').and.returnValue({
            value: () => 1,
        })
        const dependencyOptions = options()
        buildVinylPlayer(dependencyOptions)
            .with({ factories } satisfies VinylFeature<any>)
            .factories()
        expect(factories).toHaveBeenCalledOnceWith(dependencyOptions)
    })

    it('validates the dependency options', () => {
        expect(() =>
            buildVinylPlayer({
                ...options(),
                streaming: { buffering: { bufferBehind: -1 } },
            }).factories()
        ).toThrowMatching(
            (error) =>
                error instanceof ValidationError &&
                /bufferBehind/.test(error.message)
        )
    })

    describe('build', () => {
        it('builds a player with the overrides', () => {
            const deps = createMockVinylDependencies()
            const player = buildVinylPlayer(options())
                .with(dashTracks)
                .build(externalDependencies<VinylDeps>(deps))
            expect(player).toBeInstanceOf(VinylPlayer)
            expect(player.capabilities).toBe(deps.capabilities)
            player.dispose()
        })

        it('builds a player of the default factories', () => {
            const player = buildVinylPlayer(options()).build()
            expect(player).toBeInstanceOf(VinylPlayer)
            player.dispose()
        })
    })

    describe('types', () => {
        it('loads only the included track types', () => {
            const core = () => buildVinylPlayer(options()).build()
            expectTypeStrictlyEquals<
                ReturnType<typeof core>,
                VinylPlayer<
                    SourceTrackLoadOptions | SourceObjectTrackLoadOptions
                >
            >(true)

            const dashAndHls = () =>
                buildVinylPlayer(options())
                    .with(dashTracks)
                    .with(hlsTracks)
                    .with(transmuxing)
                    .build()
            expectTypeStrictlyEquals<
                ReturnType<typeof dashAndHls>,
                VinylPlayer<
                    | SourceTrackLoadOptions
                    | SourceObjectTrackLoadOptions
                    | DashTrackLoadOptions
                    | HlsTrackLoadOptions
                >
            >(true)
        })

        it('types overridden dependencies', () => {
            const overridden = () =>
                buildVinylPlayer(options()).build({
                    playbackSource: () =>
                        new PlaybackSourceImpl({
                            media: new MockHTMLAudioElement(),
                        } as any),
                })
            expectTypeStrictlyEquals<
                ReturnType<typeof overridden>,
                VinylPlayer<
                    SourceTrackLoadOptions | SourceObjectTrackLoadOptions
                >
            >(true)
        })
    })
})
