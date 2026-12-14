# matterbridge-fujitsu-fglair changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.4] - 2026-12-14

### Changed

- The author is now valkras26 in package.json, NOTICE and the file headers.

## [0.1.3] - 2026-12-14

### Changed

- The log name, which Matterbridge takes from the package description, is now the short "Matterbridge Fujitsu FGLair" instead of a full sentence.

## [0.1.2] - 2026-12-13

### Removed

- The unused `node-ansi-logger` and `node-persist-manager` dependencies inherited from the plugin template: the plugin now has no runtime dependencies (it only uses Matterbridge and Node.js built-in modules).

## [0.1.1] - 2026-12-13

### Changed

- Releases are published to npm from GitHub Actions with npm trusted publishing (provenance). No code changes.

## [0.1.0] - 2026-12-13

### Added

- [plugin]: First version, built from the Matterbridge plugin template.
- [cloud]: FGLair (Ayla Networks) client ported from homebridge-fujitsu-hvac 1.4.3: sign in, token refresh, devices, properties, datapoint writes, LAN key.
- [local]: Ayla LAN mode server ported from homebridge-fujitsu-hvac 1.4.3 (local registration, key exchange, AES-256-CBC commands and datapoints), with fallback to the cloud.
- [matter]: One Thermostat (or Room Air Conditioner with OnOff and FanControl) per unit, optional Powerful, Economy and Energy saving fan switches.
- [fan]: Option `fanAutoAsMedium`: show the auto fan speed as medium, because Apple Home locks the fan slider while the fan is on auto.

### Fixed

- [local]: The plugin registers with the unit again until the unit exchanges keys, and again when the unit goes silent; the key exchange is logged.
- [switches]: The extra switches are On/Off Plug-in Units, because Apple Home hides On/Off Light Switches.
