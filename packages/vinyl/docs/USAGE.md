# Usage Guide

# Installation

```shell
npm install @amazon/vinyl
```

## Creating a Player

To create a new player, call `createVinylPlayer` with desired configuration.
Refer to the API Documentation for configuration options.

```typescript
import { createVinylPlayer } from '@amazon/vinyl'

createVinylPlayer({ media: new Audio() })
```

### Building a Smaller Player

`createVinylPlayer` includes every feature, whether or not the application uses
it. When only some are needed, `buildVinylPlayer` builds a player of just those,
and the bundler tree-shakes the rest away:

```typescript
import { buildVinylPlayer, hlsTracks } from '@amazon/vinyl'

const player = buildVinylPlayer({ media: new Audio() }).with(hlsTracks).build()

player.load({ type: 'hls', uri: 'https://example.com/main.m3u8' })
```

`buildVinylPlayer` takes the same options as `createVinylPlayer`. Each `with`
adds a feature, and `build` constructs the player. A built player always
includes the core: playback, the track queue and preloading, `src` and
`srcObject` tracks, DRM, ads, sidecar text tracks, ABR, and auto-reset. The
optional features are:

- `dashTracks`: the `dash` track type.
- `hlsTracks`: the `hls` track type. It plays fMP4 segments, and MPEG-TS where
  the browser appends it natively (Safari, Chromium).
- `transmuxing`: converts MPEG-TS and packed audio (ADTS) to fMP4 in
  WebAssembly, for HLS on browsers without native MPEG-TS (Firefox). It also
  reads the codecs of variants that don't declare `CODECS`.

Load options are typed by the features: the player above accepts `hls`, `src`,
and `srcObject` tracks, so `player.load({ type: 'dash', ... })` is a type error.
At runtime, loading a track type the player was built without throws a
`ValidationError`.

Without `transmuxing`, an HLS segment that has to be transmuxed fails the track
with a `TransmuxerUnavailableError` (a `MediaUnsupportedError` with code
`'transmux'`). This happens on browsers without native MPEG-TS, for packed
audio, and when `containerOverrides` denies `video/mp2t`. Add `transmuxing` if
your HLS streams aren't all fMP4 and you support those browsers:

```typescript
import { buildVinylPlayer, hlsTracks, transmuxing } from '@amazon/vinyl'

const player = buildVinylPlayer({ media })
    .with(hlsTracks)
    .with(transmuxing)
    .build()
```

#### Bundle sizes

Minified bundle sizes for each set of features (esbuild, `minify`; gzip `-9`):

| Player                                                           | Minified | Gzipped |
| ---------------------------------------------------------------- | -------: | ------: |
| `createVinylPlayer` (everything)                                 |   387 kB |  121 kB |
| `buildVinylPlayer` with `dashTracks`, `hlsTracks`, `transmuxing` |   387 kB |  121 kB |
| `buildVinylPlayer` with `dashTracks`, `hlsTracks`                |   299 kB |   91 kB |
| `buildVinylPlayer` with `hlsTracks`, `transmuxing`               |   347 kB |  108 kB |
| `buildVinylPlayer` with `dashTracks`                             |   280 kB |   85 kB |
| `buildVinylPlayer` with `hlsTracks`                              |   259 kB |   78 kB |
| `buildVinylPlayer` (core: `src` and `srcObject` only)            |   167 kB |   49 kB |

`transmuxing` adds 88 kB, nearly all of it the embedded WebAssembly. On their
own, `dashTracks` adds 113 kB to the core and `hlsTracks` 92 kB, but together
they add only 132 kB, because they share the MSE streaming pipeline (buffering,
ABR, segment scheduling).

#### Dependency overrides

`build` takes the same dependency factory overrides as `createVinylPlayer`'s
second argument. They replace the core's or a feature's factories, and they are
type-checked against the built player's dependencies:

```typescript
const player = buildVinylPlayer({ media })
    .with(dashTracks)
    .build({ adBreakResolver: () => adBreakResolver })
```

`factories()` returns the built dependency factories without creating a player,
for composing them yourself. Builders are immutable: `with` returns a new
builder, so a partly built one can be shared.

A feature is a `VinylFeature`. It has optional `factories(options)`, which
returns player-level dependency factories merged over the core's (later features
win over earlier ones), and `trackFactories(deps)`, which returns track
factories keyed by the track type they load.

## Loading Tracks

Tracks are constructed as-needed from load configuration objects.

For DRM configuration and encrypted content, see
[DRM Configuration](./DRM_CONFIGURATION.md).

Tracks are constructed when they are prefetched, then disposed when they are no
longer in the queue and the cache evicts tracks least recently used.

Basic example:

```typescript
import { createVinylPlayer } from '@amazon/vinyl'

const media = new Audio()
media.controls = true
document.body.appendChild(media)

const player = createVinylPlayer({ media })
player.load(
    {
        type: 'src',
        uri: 'https://example.com/myTrack.mp3',
    },
    {
        type: 'dash',
        uri: 'https://example.com/myNextTrack.mpd',
    },
    {
        type: 'hls',
        uri: 'https://example.com/myTrack.m3u8',
    }
)
```

### HLS Track Configuration

HLS tracks use the `'hls'` type and play fMP4 HLS streams via Media Source
Extensions. This works on all browsers that support MSE (Chrome, Firefox, Edge,
Safari 17+). The `uri` should point to an HLS main playlist (`.m3u8`).

```typescript
player.load({
    type: 'hls',
    uri: 'https://example.com/main.m3u8',
})
```

Media playlists are fetched lazily — only the variant selected by ABR is
fetched, and results are cached. For video content with separate audio
renditions, the audio rendition playlist is resolved automatically.

Because HLS tracks use the same MSE pipeline as Dash, they benefit from all of
Amazon Vinyl's streaming features: adaptive bitrate switching, track preloading
and prefetching, quality filtering, buffering control, and network
prioritization.

A custom manifest provider can be supplied to override the default fetch
behavior:

```typescript
player.load({
    type: 'hls',
    uri: 'unique_identifier',
    manifestProvider: async (abort) => {
        const baseUrl = 'https://example.com/main.m3u8'
        const response = await requestWithRetry(baseUrl, undefined, { abort })
        const text = await response.text()
        const mainPlaylist = parseMainPlaylist(text)
        return {
            mainPlaylist,
            baseUrl,
            getMediaPlaylist: memoize(
                async (uri) => {
                    const resp = await requestWithRetry(new URL(uri, baseUrl))
                    return parseMediaPlaylist(await resp.text())
                },
                (uri) => uri
            ),
        }
    },
})
```

> **Note:** HLS via MSE supports both fMP4 streams (those with `#EXT-X-MAP`) and
> MPEG-TS streams. MPEG-TS video is appended as `video/mp2t` where the
> platform's MSE supports it, and otherwise transmuxed to fMP4 on the fly by a
> WebAssembly transmuxer; audio-only MPEG-TS and packed audio (ADTS) are always
> transmuxed. MPEG-TS via MSE does not support encrypted content — for encrypted
> MPEG-TS, use native HLS playback on Safari and iOS by loading the stream with
> the `'src'` track type.
>
> To always transmux MPEG-TS (e.g. on a platform whose native MPEG-TS playback
> is unreliable), deny the container; to append it natively even where the
> platform reports it unsupported, allow it:
>
> ```ts
> player.configure({ containerOverrides: { 'video/mp2t': 'deny' } })
> ```
>
> If a native MPEG-TS append fails, the track reloads transmuxed, and MPEG-TS is
> transmuxed for the rest of the page's life (in every player, and even with
> `'allow'`), like a codec that fails to decode is denylisted.
>
> A variant with muxed AAC audio and video (no `AUDIO` rendition group) is a
> single video stream carrying both (other muxed audio codecs, such as AC-3 and
> MP3, are dropped), so `allowedContentTypes: ['audio']` plays nothing for a
> stream whose audio is only muxed with video. Audio-only variants beside muxed
> variants are ignored.

### Dash Track Configuration

Dash track default behavior is to treat the `uri` as the Dash MPD location. This
can be overridden with a custom manifest provider, which is returns a parsed
dash manifest.

DASH streams may use ISO-BMFF (MP4/fMP4) or WebM containers, with
`SegmentTemplate`, `SegmentList`, or `SegmentBase` addressing. `SegmentBase`
streams are indexed from their ISO-BMFF `sidx` box or WebM `Cues` element as
appropriate. Codec support (e.g. AVC/HEVC/VP9 video, AAC/Opus/FLAC audio) is
gated by the browser's Media Source Extensions support.

```typescript
player.load({
    type: 'dash',
    uri: 'unique_identifier',
    manifestProvider: async () => {
        const response = await requestWithRetry('https://example.com/service')
        const manifestStr = await response.json().MPD
        return {
            manifest: parseDashManifest(manifestStr),
            baseUri: new URL('https://example.com'),
        }
    },
})
```

Load sets the queue. To begin playback, invoke `player.play()`. Depending on
browser autoplay policies, the first call to `play()` must be in response to a
user interaction such as a click, touch, key, or voice event.

```html
<script>
    function play() {
        // play() rejections should be handled, but are typically recoverable. Reasons for rejection include
        // an AbortError from a track change, or NotAllowed due to not being first called from a user interaction such
        // as a click or keypress.
        // Not catching rejections will result in unhandled promise rejections logging to the console.
        player.play().catch((error) => console.warn(error))
    }
</script>

<body>
    <button onclick="play()">PLAY</button>
</body>
```

To append tracks to the current queue without stopping the currently playing
track, use `enqueue`.

### Track Preload

To preload tracks without adding them to the queue, for example on a mouse
hover, use `preload`. `preload` creates and caches the track.

Usage example:

```html
<script>
    const track = {
        type: 'src',
        uri: 'https://example.com/myTrack.mp3',
    }

    function preload() {
        player.preload(track)
    }

    function load() {
        player.load(track)
    }
</script>
<body>
    <img
        alt="play"
        src="https://example.com/image.jpg"
        onmouseenter="preload()"
        onclick="load()"
    />
</body>
```

#### Preload Cache

If a list of tracks are provided to preload, the cache capacity will
automatically grow to accommodate all provided tracks.

Cached preloaded tracks are disposed automatically. When the cache capacity has
been reached, the least recently used track will be disposed.

### Track Enqueue

To append tracks to the current queue without affecting playback, use `enqueue`.

Usage example:

```typescript
player.on('trackActivated', () => {
    if (player.queue.length < 2) {
        // Queue is nearing exhaustion, append more tracks
        player.enqueue(
            {
                type: 'src',
                uri: 'https://example.com/myTrack1.mp3',
            },
            {
                type: 'dash',
                uri: 'https://example.com/myTrack2.mpd',
            },
            {
                type: 'dash',
                uri: 'https://example.com/myTrack3.mpd',
            }
        )
    }
})
```

### Track Events

See `TrackControllerEventMap` in API Docs for full documentation.

- `trackActivated` - Emitted when a track becomes active (carries the track).
- `trackDeactivated` - Emitted when the active track is torn down, because it
  was superseded by another track or unloaded.
- `trackEnded` - Emitted once a track has fully finished, _after_ its postroll
  ad if any. Prefer this over `ended` to detect true track completion.
- `queueEnded` - Emitted when the last track of the playback queue has ended.

When the last track in the queue has ended, it will not automatically be
unloaded. To automatically unload when the queue ends, one could write:

`player.on('queueEnded', () => player.unload())`

When a track ends, a low-level `ended` event is emitted before the queue moves
to the next track; if an `ended` handler changes the queue, the automatic track
transition is canceled. Note that `ended` also fires for each ad (ads share the
media element) and, for a track with a postroll, fires _before_ the postroll
plays — so use `trackEnded` (above) to detect that a track is actually done.

For example, to interrupt an automatic queue transition, one could write:

```typescript
player.on('ended', () => {
    if (shouldInterrupt) player.clearQueue()
})
```

### Track Preloading/Prefetching Configuration

To change initial cache capacity or number of tracks prefetched, when
constructing the player, provide configuration to `trackController`.

Example:

```typescript
import { createVinylPlayer } from '@amazon/vinyl'

createVinylPlayer(
    { media: new Audio() },
    {
        trackController: {
            trackPrefetchCount: 3,
            preloadCapacity: 5,
        },
    }
)
```

Increasing prefetch count can reduce playback delay when rapidly skipping tracks
at the cost of increased memory and network usage.

## Playback Control

Controlling playback should be done through the Amazon Vinyl player reference,
not the media element. This is to ensure that controls are consistent across
browsers and devices.

The basic playback operations are `play`, `pause`, and `seekTo`.

`play()` invokes `play()` on the media element with additional safety around
awaiting track loading. Unlike when using the media element, `play` and `pause`
may be invoked before the track has finished loading.

`play` may reject if interrupted from another track load, or if the media
element is not 'unlocked' by calling `play` in response to a user interaction.
User interactions include click, touch, tap, key, or voice events. Autoplay
policies are browser-dependent, and may not apply to all devices such as
televisions.

It is recommended to connect UI elements such as a play button to a synchronous
call to `play()`, and adding a rejection handler which may ignore play
rejections.

`seekTo` seeks the media to the given time. `seekTo` has additional safety over
setting currentTime on the media element directly. `seekTo` awaits track
seekable ranges, ensures seeking is to a seekable time range, and ensures rapid
seek operations resolves to the final time.

For full documentation on playback commands, see the API Docs for
`PlaybackController`.

## Playback Events

When observing Amazon Vinyl events, use `on` for event registration.

Example:

```typescript
const timeUpdateSub = player.on('timeUpdate', (event) => {
    console.log(`currentTime is now ${player.currentTime}.`)
})
```

Invoke the returned Unsubscribe callback to remove the handler. If the player is
disposed, the handlers will be cleared.

Read the API Docs on `PlaybackControllerEventMap` for the full list of playback
events. Most events are directly from the media element, but there are
additional second-order events such as 'played', 'waited', or 'mutedChange'.

### Stall Detection

Vinyl detects when the play head freezes during playback (no `timeUpdate` for
longer than a threshold) and reports it as a `stallEntered`/`stallEnded` pair.
Unlike the media's `waiting`/`waited` events, a stall is only reported once
playback has actually been observed — never during initial loading or while
awaiting a seek — and `stallEnded` carries the full frozen duration.

```typescript
player.on('stallEntered', () => {
    // The play head has frozen mid-playback; e.g. show a buffering spinner.
})
player.on('stallEnded', (event) => {
    // event.reason is one of 'playing' (resumed), 'pause', 'seeking', 'emptied'.
    // event.duration is the number of seconds the play head was frozen,
    // measured from the last timeUpdate before the freeze.
    console.log(`stalled for ${event.duration}s, ended by ${event.reason}`)
})
```

The freeze threshold defaults to 1 second and is configurable via the
`stallThreshold` playback option.

### Buffer Status

There are two concepts to understand when talking about how much data is
buffered: `buffered` data and `fetched` data. `fetched` data refers to data
streamed from the network. `buffered` data refers to data that has finished
decoding and decrypting. When indicating to the user how much data is loaded,
the fetched time ranges is the more relevant of the two.

To show an indicator for prefetch, use the `fetchedRangesChange` event and
`fetchedTimePercent` property.

```typescript
function setPrefetched(percent: number) {
    // Update UI
}

player.on('fetchedRangesChange', () => {
    setPrefetched(player.fetchedTimePercent)
})
setPrefetched(0)
```

### Append Mode

Media is appended in the MSE `'segments'` mode by default: each segment is
placed by its own media timestamps. For DASH, the offset comes from the Period
(`Period@start − presentationTimeOffset`); for HLS, it's anchored at the
playlist time of the first segment in a continuous run. This keeps audio and
video in sync when the manifest's segment times are only approximate, for
example a `SegmentList@duration` over variable-length segments.

`'sequence'` mode positions each run of appends at the manifest's segment start
time instead, ignoring the media timestamps. It's kept for compatibility:

```typescript
const player = createVinylPlayer({
    streaming: {
        buffering: {
            appendMode: 'sequence', // default: 'segments'
        },
    },
})
```

With approximate manifest times, `'sequence'` mode shifts each track by its own
error, so audio and video can go out of sync after a seek or quality switch.

### Buffer Behind

By default, 30 seconds of media are kept buffered behind the playhead, and older
media is removed. To change it, set `bufferBehind`, the seconds of media to keep
behind the playhead; `Infinity` keeps it all until the browser evicts media to
make room:

```typescript
const player = createVinylPlayer({
    streaming: {
        buffering: {
            bufferBehind: 60, // default: 30
        },
    },
})
```

Older media is removed as buffering continues, at segment boundaries: a removal
ends at the start of the latest segment at least `bufferBehind` seconds behind
the playhead, and always keeps the whole segment before the one being played. At
least `bufferBehind` seconds stay buffered, plus up to a segment or two.

This assumes each segment starts with a keyframe, as seeking and quality
switches already do: a browser removing frames also removes the frames decoded
from them, up to the next keyframe. Keeping the previous segment leaves room for
a segment whose first keyframe comes a little after its start.

## Quality Information

Amazon Vinyl provides access to media quality information for different content
types (audio, video, text) through quality accessor methods. Quality metadata
progresses through three stages:

- **Streaming Quality**: The quality being requested for streaming
- **Buffering Quality**: The quality currently being buffered/decoded
- **Playback Quality**: The quality currently being played back

### Accessing Quality Information

```typescript
// Get current content types (e.g., Set(['audio', 'video']))
const contentTypes = player.contentTypes

// Get quality for specific content type
const audioStreamingQuality = player.getStreamingQuality('audio')
const videoBufferingQuality = player.getBufferingQuality('video')
const audioPlaybackQuality = player.getPlaybackQuality('audio')

// Returns null if no quality available for the content type
const textQuality = player.getStreamingQuality('text') // null if no text track
```

### Quality Change Events

Listen for quality changes across all content types:

```typescript
player.on('contentTypesChange', (event) => {
    console.log('Content types changed:', event.previous, '→', event.current)
})

player.on('streamingQualityChange', (event) => {
    console.log(
        'Streaming quality changed:',
        event.previous,
        '→',
        event.current
    )
})

player.on('bufferingQualityChange', (event) => {
    console.log(
        'Buffering quality changed:',
        event.previous,
        '→',
        event.current
    )
})

player.on('playbackQualityChange', (event) => {
    console.log('Playback quality changed:', event.previous, '→', event.current)
})
```

## Adaptive Bitrate Configuration

Adaptive bitrate behavior is configured through `player.configure({ abr })` and
can be changed at any time; the timeline is re-evaluated on the next quality
selection.

### Capping Bandwidth

Use `abr.maxBandwidth` to cap the maximum per-second bandwidth (in bits per
second) of any selectable quality. This is a soft cap: if no qualities fit
within the limit, the lowest-bandwidth quality is selected so playback remains
possible. Setting `maxBandwidth` to `0` therefore pins playback to the lowest
available quality.

`maxBandwidth` has no effect when `strategy` is `AbrStrategy.LOWEST` or
`AbrStrategy.HIGHEST`, since those strategies pin selection regardless of
bandwidth.

```typescript
// Limit selectable qualities to 1.5 Mbps or less.
player.configure({
    abr: {
        maxBandwidth: 1_500_000,
    },
})

// Pin to the lowest available quality.
player.configure({ abr: { maxBandwidth: 0 } })

// Remove the cap.
player.configure({ abr: { maxBandwidth: null } })
```

## Sidecar Text Tracks

Vinyl discovers WebVTT subtitle tracks delivered alongside HLS or DASH content
("sidecar" subtitles) and exposes them through `VinylPlayer`.

### Discovery

For HLS, the player reads `EXT-X-MEDIA:TYPE=SUBTITLES` renditions from the
multivariant playlist. The rendition's `URI` may point at a `.vtt` file directly
or at a media playlist (`.m3u8`) whose segments are individual `.vtt` files;
both forms are supported.

For DASH, the player reads `<AdaptationSet contentType="text">` (or any
`<AdaptationSet>` with a `text/*` `mimeType`). Each `<Representation>`'s
`BaseURL` chain is resolved against the manifest URL to produce the absolute
text track URL. Segmented text codecs (`stpp`, `wvtt`) are not surfaced in v1.

Discovery happens automatically when a track loads — applications need only
listen for the `textTracksChange` event or read `player.textTracks`.

### Selecting captions

Caption selection is **declarative**: it is driven entirely by the `text` option
(`VinylOptions.text`), so a choice persists across track changes (e.g. across an
ad break) and re-resolves against whatever the next source exposes. There is no
imperative `setActiveTextTrack` call.

```typescript
type CaptionMode = 'on' | 'off' | 'forced'

interface TextTrackSelection {
    id?: string | null // exact track id (wins over the other criteria)
    kind?: TextTrackKind | null // restrict to a kind, e.g. 'captions'
    language?: string | readonly string[] | null // preferred language(s)
    forced?: boolean | null // explicit forced-ness filter (overrides the mode)
}

interface TextTrackControllerOptions {
    enabled?: CaptionMode | null // default 'forced'
    selection?: TextTrackSelection | null
}
```

- `enabled` gates rendering: `'off'` shows nothing, `'forced'` shows only forced
  (narrative) tracks, `'on'` shows the full subtitle track. The default is
  `'forced'`.
- `selection.language` unset (or empty) falls back to the platform's
  `navigator.languages`.
- `selection.forced`, when set, is an explicit filter that overrides the
  forced/full split implied by `enabled`.

```typescript
// Default (no config): forced captions in the platform's preferred languages.

// Full subtitles in a specific language:
player.configure({ text: { enabled: 'on', selection: { language: 'en' } } })

// Forced narrative captions only, for a language:
player.configure({ text: { enabled: 'forced', selection: { language: 'es' } } })

// A specific discovered track by id:
player.configure({ text: { enabled: 'on', selection: { id: someTrack.id } } })

// Turn captions off:
player.configure({ text: { enabled: 'off' } })
```

The player still exposes the discovered list, the active selection, and change
events (read-only):

```typescript
console.log(player.textTracks)
// → [{ id, kind: 'subtitles', language: 'en', label: 'English', default: true,
//      forced: false, characteristics: [], uri: 'https://.../subs/en.vtt',
//      mimeType: 'text/vtt' }, ...]
console.log(player.activeTextTrack)

player.on('textTracksChange', (event) => {
    console.log('Text tracks updated:', event.current)
})
player.on('activeTextTrackChange', (event) => {
    console.log('Active text track:', event.current)
})
player.on('textTrackError', (event) => {
    console.warn('Failed to load track', event.track.label, event.error)
})
```

### Forced subtitles

A track flagged `forced` carries essential text (e.g. translations of
foreign-language dialogue) that is meant to display even when the user has not
enabled full subtitles. A `forced` track shares its `language` with the full
track, so selection distinguishes them by the `forced` flag rather than language
alone. Media characteristics / accessibility roles are surfaced in
`characteristics` (HLS `CHARACTERISTICS`, DASH `Role`/`Accessibility`).

Because `enabled` defaults to `'forced'`, out of the box the player shows a
forced track for the platform's preferred languages when one is discovered, and
nothing otherwise.

### Rendering

When a track is selected, Vinyl fetches the WebVTT, parses it, and adds the cues
to a `TextTrack` on the underlying media element via
`HTMLMediaElement.addTextTrack`. By default that track is `'showing'` and the
**browser renders** the cues (styleable only through the limited `::cue`
pseudo-element).

For full control over caption styling and placement, inject a
`TextTrackRenderer` — Vinyl ships `HtmlTextTrackRenderer`, which paints cues as
an HTML overlay you position yourself:

```typescript
import { createVinylPlayer, HtmlTextTrackRenderer } from '@amazon/vinyl'

const captions = new HtmlTextTrackRenderer()
const player = createVinylPlayer({ media, textTrackRenderer: captions })
videoContainer.appendChild(captions.element) // position it over the video
```

With a renderer injected, the DOM `TextTrack` is kept `'hidden'` (used only for
cue timing) and the renderer paints the active cues, honoring each cue's WebVTT
settings (`position` / `line` / `size` / `align` / `vertical`), cue payload tags
(`<c.class>`, `<i>`, `<b>`, `<v>`, `<lang>`, …), and `STYLE`-block `::cue`
rules. Implement the `TextTrackRenderer` interface for a fully custom renderer.

## Ad Breaks

Vinyl surfaces ad breaks through a single, provider-agnostic API on
`VinylPlayer`, whether they are interstitials (HLS Interstitials, DASH
alternative MPD events) played as separate ad tracks, or stitched (SSAI) breaks
signalled with SCTE-35 in HLS date ranges or DASH MPD events. See
[ADS.md](./ADS.md) for the model, the signals read, and ad decisioning (VAST).

### Discovery

For HLS, the player reads `EXT-X-DATERANGE` tags with
`CLASS="com.apple.hls.interstitial"` from the media playlist. Each interstitial
is mapped to an abstract `AdBreakInfo`:

- Its wall-clock `START-DATE` is converted to a media-timeline start time by
  correlating it with the playlist's `EXT-X-PROGRAM-DATE-TIME` anchor.
- Its duration is resolved from `DURATION`, else the `START-DATE`/`END-DATE`
  span, else `PLANNED-DURATION`.
- An `X-ASSET-URI` yields a single resolved ad; an `X-ASSET-LIST` yields a break
  whose assets are resolved asynchronously (empty `ads` up front).
- The break is classified as `preroll`, `midroll`, or `postroll`.

Date ranges carrying `SCTE35-OUT` / `SCTE35-IN` / `SCTE35-CMD` become stitched
breaks. For DASH, `EventStream` events in the SCTE 214-1 SCTE-35 schemes become
stitched breaks with an ad per ad Period, and alternative MPD insert / replace
events become interstitial breaks.

Discovery happens automatically when a track loads — applications need only
listen for the `currentTrackAdsChange` event or read `player.currentTrackAds`.

### API

```typescript
// Inspect the ad breaks known for the current media (ordered by start time).
console.log(player.currentTrackAds)
// → { trackUri, adBreaks: [{ id, startTime: 12, duration: 15,
//      placement: 'midroll', restrict, once, resumeOffset,
//      ads /* resolver → AdInfo[] */ }, ...] }

// Inspect the break currently containing the playhead, if any.
console.log(player.currentAdBreak)

// React to changes and boundary crossings.
player.on('currentTrackAdsChange', (event) => {
    console.log('Ad breaks updated:', event.current)
})
player.on('adBreakEntered', ({ adBreak }) => {
    console.log('Entered ad break', adBreak.id)
})
player.on('adBreakCompleted', ({ adBreak, resumePosition }) => {
    console.log('Completed ad break', adBreak.id, '→ resume at', resumePosition)
})
```

`adBreakEntered` fires when the playhead enters a break; `adBreakCompleted`
fires when it finishes (all ads played, were skipped, or it had none), carrying
the `resumePosition` at which content resumes. Breaks with an unknown duration
surface in `currentTrackAds` but never mark the playhead as inside a break until
their span resolves. See [ADS.md](./ADS.md) for the full ad event set.
