# Amazon Vinyl

[![Website](https://img.shields.io/badge/website-amazonmusic.github.io%2Fvinyl-blue)](https://amazonmusic.github.io/vinyl)
[![CI](https://github.com/amazonmusic/vinyl/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/amazonmusic/vinyl/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/amazonmusic/vinyl/branch/main/graph/badge.svg)](https://codecov.io/gh/amazonmusic/vinyl)

Amazon Vinyl is an HTML5 playback engine for Dash and HLS streaming. It features
high stability, performance, bundle size, compatibility, and standards
compliance.

## Performance

Amazon Vinyl is designed with a strong focus on performance, leveraging advanced
techniques to deliver a seamless user experience. It supports network
prioritization, ensuring that critical data is delivered first for uninterrupted
playback. Just-in-time buffering allows Amazon Vinyl to efficiently manage
resources by decoding data only when needed, minimizing delays. The custom
sub-millisecond SAX DASH parser enables lightning-fast processing of media
streams, further reducing initial playback delay. Additionally, Amazon Vinyl’s
track preloading feature allows applications to anticipate user actions, loading
tracks in advance to eliminate any lag or buffering during transitions,
resulting in smooth, responsive audio playback.

## Footprint

Amazon Vinyl takes an opinionated, zero-runtime-dependency stance. By shedding
any dependent frameworks or libraries, Amazon Vinyl bundles at about 400 kB (125
kB gzipped), making it 50-90% smaller than alternatives, which improves
performance, compatibility, and project longevity. A player built with only the
features it needs is smaller still: 85 kB gzipped for DASH alone, 78 kB for HLS
alone (see
[Building a Smaller Player](./packages/vinyl/docs/USAGE.md#building-a-smaller-player)).
Provided configuration can be tuned to optimize for low-memory or variable
network-devices.

## Premium Quality

Amazon Vinyl supports ultra-high-definition audio for exceptional sound quality
even on devices with limited memory resources. It achieves this by efficiently
managing data, allowing it to work within small source buffer quotas. This means
that, despite the high demands of processing detailed audio files, the engine
can still deliver crystal-clear sound without overwhelming the device's memory,
making high-fidelity audio accessible to a broader range of devices.

## Compatibility

To ensure high compatibility across various devices and browsers, integration
tests are run on BrowserStack, a cloud-based testing platform. This allows
developers to simulate real-world conditions by testing the application on
multiple operating systems, browsers, and devices. By identifying and fixing
issues in this diverse environment, the platform guarantees that the application
works seamlessly for all users, regardless of their chosen device or browser,
leading to a more reliable and consistent user experience.

Amazon Vinyl NPM bundles contain ES5 and ES6 versions, compatible across 99.9%
of browsers.

Amazon Vinyl currently supports Widevine (Chrome/Firefox), FairPlay (all iOS
browsers, or Safari macOS), and PlayReady (Edge).

| Browser                 | Support             |
| ----------------------- | ------------------- |
| Google Chrome           | v52+                |
| Mozilla Firefox         | v52+                |
| Safari                  | HLS v11+, Dash v17+ |
| Microsoft Edge          | v18+                |
| Chromium (Opera, Brave) | v52+                |

Amazon Vinyl supports Dash and HLS streaming via MSE on all browsers listed
above. DASH plays the ISO-BMFF (MP4/fMP4) and WebM containers. HLS plays fMP4
and MPEG-TS: MPEG-TS is appended as is where the platform's MSE supports it
(e.g. Chromium), and otherwise transmuxed to fMP4 on the fly by a WebAssembly
transmuxer (Chrome 57+, Firefox 52+, Safari 11+). Native HLS with FairPlay DRM
is supported on Safari and iOS.

# Extensibility

Extensibility is a key feature of the system, achieved through the use of
dependency injection and support for adding custom track types. Dependency
injection allows developers to easily swap out components or services, making
the system more flexible and adaptable to different needs. Additionally, the
ability to add custom track types enables developers to extend the functionality
of the playback engine, allowing it to support new service providers, audio
formats or specialized processing workflows.

# Getting Started

For installation instructions and detailed API documentation, see the
[Usage Guide](./packages/vinyl/docs/USAGE.md) or visit
[amazonmusic.github.io/vinyl](https://amazonmusic.github.io/vinyl).

## Security

See [CONTRIBUTING](CONTRIBUTING.md#security-issue-notifications) for more
information.

## Contributing

See [CONTRIBUTING](CONTRIBUTING.md) for more information.

## License

This project is licensed under the Apache-2.0 License.

## Packages

| Package                                                       | Version                                                                                                                           | Minified + gzipped                                                                                                                          |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| [@amazon/vinyl](./packages/vinyl)                             | [![npm](https://img.shields.io/npm/v/@amazon/vinyl.svg)](https://www.npmjs.com/package/@amazon/vinyl)                             | [![size](https://img.shields.io/bundlejs/size/@amazon/vinyl.svg?label=)](https://bundlejs.com/?q=@amazon/vinyl)                             |
| [@amazon/vinyl-browserstack](./packages/vinyl-browserstack)   | [![npm](https://img.shields.io/npm/v/@amazon/vinyl-browserstack.svg)](https://www.npmjs.com/package/@amazon/vinyl-browserstack)   | [![size](https://img.shields.io/bundlejs/size/@amazon/vinyl-browserstack.svg?label=)](https://bundlejs.com/?q=@amazon/vinyl-browserstack)   |
| [@amazon/vinyl-cache-manager](./packages/vinyl-cache-manager) | [![npm](https://img.shields.io/npm/v/@amazon/vinyl-cache-manager.svg)](https://www.npmjs.com/package/@amazon/vinyl-cache-manager) | [![size](https://img.shields.io/bundlejs/size/@amazon/vinyl-cache-manager.svg?label=)](https://bundlejs.com/?q=@amazon/vinyl-cache-manager) |
| [@amazon/vinyl-di](./packages/vinyl-di)                       | [![npm](https://img.shields.io/npm/v/@amazon/vinyl-di.svg)](https://www.npmjs.com/package/@amazon/vinyl-di)                       | [![size](https://img.shields.io/bundlejs/size/@amazon/vinyl-di.svg?label=)](https://bundlejs.com/?q=@amazon/vinyl-di)                       |
| [@amazon/vinyl-hls-parser](./packages/vinyl-hls-parser)       | [![npm](https://img.shields.io/npm/v/@amazon/vinyl-hls-parser.svg)](https://www.npmjs.com/package/@amazon/vinyl-hls-parser)       | [![size](https://img.shields.io/bundlejs/size/@amazon/vinyl-hls-parser.svg?label=)](https://bundlejs.com/?q=@amazon/vinyl-hls-parser)       |
| [@amazon/vinyl-mpd-parser](./packages/vinyl-mpd-parser)       | [![npm](https://img.shields.io/npm/v/@amazon/vinyl-mpd-parser.svg)](https://www.npmjs.com/package/@amazon/vinyl-mpd-parser)       | [![size](https://img.shields.io/bundlejs/size/@amazon/vinyl-mpd-parser.svg?label=)](https://bundlejs.com/?q=@amazon/vinyl-mpd-parser)       |
| [@amazon/vinyl-observable](./packages/vinyl-observable)       | [![npm](https://img.shields.io/npm/v/@amazon/vinyl-observable.svg)](https://www.npmjs.com/package/@amazon/vinyl-observable)       | [![size](https://img.shields.io/bundlejs/size/@amazon/vinyl-observable.svg?label=)](https://bundlejs.com/?q=@amazon/vinyl-observable)       |
| [@amazon/vinyl-transmux](./packages/vinyl-transmux)           | [![npm](https://img.shields.io/npm/v/@amazon/vinyl-transmux.svg)](https://www.npmjs.com/package/@amazon/vinyl-transmux)           | [![size](https://img.shields.io/bundlejs/size/@amazon/vinyl-transmux.svg?label=)](https://bundlejs.com/?q=@amazon/vinyl-transmux)           |
| [@amazon/vinyl-tsx](./packages/vinyl-tsx)                     | [![npm](https://img.shields.io/npm/v/@amazon/vinyl-tsx.svg)](https://www.npmjs.com/package/@amazon/vinyl-tsx)                     | [![size](https://img.shields.io/bundlejs/size/@amazon/vinyl-tsx.svg?label=)](https://bundlejs.com/?q=@amazon/vinyl-tsx)                     |
| [@amazon/vinyl-util](./packages/vinyl-util)                   | [![npm](https://img.shields.io/npm/v/@amazon/vinyl-util.svg)](https://www.npmjs.com/package/@amazon/vinyl-util)                   | [![size](https://img.shields.io/bundlejs/size/@amazon/vinyl-util.svg?label=)](https://bundlejs.com/?q=@amazon/vinyl-util)                   |
| [@amazon/vinyl-validation](./packages/vinyl-validation)       | [![npm](https://img.shields.io/npm/v/@amazon/vinyl-validation.svg)](https://www.npmjs.com/package/@amazon/vinyl-validation)       | [![size](https://img.shields.io/bundlejs/size/@amazon/vinyl-validation.svg?label=)](https://bundlejs.com/?q=@amazon/vinyl-validation)       |
| [@amazon/vinyl-xml](./packages/vinyl-xml)                     | [![npm](https://img.shields.io/npm/v/@amazon/vinyl-xml.svg)](https://www.npmjs.com/package/@amazon/vinyl-xml)                     | [![size](https://img.shields.io/bundlejs/size/@amazon/vinyl-xml.svg?label=)](https://bundlejs.com/?q=@amazon/vinyl-xml)                     |
