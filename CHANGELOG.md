# matterbridge-fujitsu-fglair changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - Dev branch

### Added

- [plugin]: First version, built from the Matterbridge plugin template.
- [cloud]: FGLair (Ayla Networks) client ported from homebridge-fujitsu-hvac 1.4.3: sign in, token refresh, devices, properties, datapoint writes, LAN key.
- [local]: Ayla LAN mode server ported from homebridge-fujitsu-hvac 1.4.3 (local registration, key exchange, AES-256-CBC commands and datapoints), with fallback to the cloud.
- [matter]: One Thermostat (or Room Air Conditioner with OnOff and FanControl) per unit, optional Powerful, Economy and Energy saving fan switches.
