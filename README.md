# matterbridge-fujitsu-fglair

A [Matterbridge](https://matterbridge.io) plugin for Fujitsu General air conditioners that use the FGLair app (Ayla Networks cloud). It replaces the Homebridge plugin `homebridge-fujitsu-hvac` 1.4.3 and keeps its configuration options.

Each unit of the FGLair account becomes one Matter endpoint: a Thermostat (default) or a Room Air Conditioner. Optional extra switches expose Powerful mode, Economy mode and the Energy saving fan.

## How it talks to the unit

1. **Cloud, always at start**: the plugin signs in to FGLair with the account, lists the units, reads their properties and fetches each unit's LAN key (`lanip_key`). The cloud is required for this step.
2. **Local (LAN) mode, when possible**: like the Homebridge plugin, the plugin runs a small HTTP server and registers it with the unit (`POST http://<unit>/local_reg.json`). The unit connects back, exchanges keys and then polls the server for commands and posts every property change, all encrypted with AES-256-CBC keys derived from the LAN key. While this session works, commands go over the LAN and the cloud is not polled.
3. **Cloud fallback**: when the local session is down (not keyed yet, the unit did not answer, or no LAN key), commands are written to the cloud as datapoints and the cloud is polled every `pollInterval` seconds. A broken local session is restarted after 5 minutes, as in the original.

If the cloud goes down after the local session is up, local control keeps working: the LAN key is kept in memory, key exchanges and restarts reuse it, and the unit IP from the last device read. A restart of Matterbridge, however, needs the cloud again (to list the units and get the LAN key).

Matterbridge must run with host networking (or otherwise be reachable from the unit on the local server port), and on the unit's LAN.

## Matter mapping

| FGLair property                                              | Matter                                                                            | Notes                                                                                                                                    |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `operation_mode` 0 off, 2 auto, 3 cool, 4 dry, 5 fan, 6 heat | Thermostat `systemMode` Off, Auto, Cool, Dry, FanOnly, Heat                       | With `offMode` fan (dry), the fan (dry) mode shows as Off and Off sends 5 (4)                                                            |
| `adjust_temperature` (0.1 °C)                                | `occupiedHeatingSetpoint` and `occupiedCoolingSetpoint` (both the same), 16-30 °C | Writes rounded to 0.5 °C; Heat uses the heating setpoint, Cool/Dry the cooling setpoint, Auto the changed one or the midpoint of a range |
| `display_temperature` ((v - 5000) / 100 °C)                  | `localTemperature`                                                                | Units without a room sensor show the target                                                                                              |
| derived                                                      | `thermostatRunningMode`, `thermostatRunningState`                                 | Heating/cooling when 0.5 °C away from the target, as the original                                                                        |
| `fan_speed` 0 quiet, 1 low, 2 medium, 3 high, 4 auto         | FanControl (Room Air Conditioner only) `fanMode` / `percentSetting`               | quiet 10 %, low 33 %, medium 66 %, high 100 %, auto = Auto                                                                               |
| on/off                                                       | OnOff (Room Air Conditioner only)                                                 | Off sends `offMode`; On restores the last mode                                                                                           |
| `powerful_mode`, `economy_mode` 0/1                          | extra On/Off Plug-in Unit (outlet) endpoints                                      | Only when the unit lists the property                                                                                                    |

The Matter Thermostat device type does not allow a FanControl server, so fan speed is only exposed with `deviceType: airConditioner`.

## Configuration

```json
{
  "name": "matterbridge-fujitsu-fglair",
  "type": "DynamicPlatform",
  "username": "you@example.com",
  "password": "your-fglair-password",
  "region": "eu",
  "offMode": "off",
  "deviceType": "thermostat",
  "powerfulModeSwitch": true,
  "economyModeSwitch": true,
  "energySavingFanSwitch": false,
  "fanAutoAsMedium": false,
  "localMode": true,
  "localIP": "",
  "localPort": 0,
  "pollInterval": 30,
  "whiteList": [],
  "blackList": [],
  "debug": false,
  "unregisterOnShutdown": false
}
```

| Option                                                             | Default      | Meaning                                                                                                      |
| ------------------------------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------------------------ |
| `username`, `password`                                             |              | FGLair account                                                                                               |
| `region`                                                           | `eu`         | `eu`, `us` or `cn` (anything else is treated as `us`, as the original)                                       |
| `offMode`                                                          | `off`        | What Matter Off sets on the unit: `off`, `fan` or `dry`                                                      |
| `deviceType`                                                       | `thermostat` | `thermostat` or `airConditioner`                                                                             |
| `powerfulModeSwitch`, `economyModeSwitch`, `energySavingFanSwitch` | `false`      | Extra switches                                                                                               |
| `fanAutoAsMedium`                                                  | `false`      | Show auto fan as medium (66 %): Apple Home has no fan Auto and locks the fan slider while the fan is on auto |
| `localMode`                                                        | `true`       | Use Ayla LAN mode when possible                                                                              |
| `localIP`                                                          | empty        | IP of this host the unit connects to; empty picks the host IPv4 address in the unit's subnet                 |
| `localPort`                                                        | `0`          | Port of the local server; 0 picks a free port (the original always did)                                      |
| `pollInterval`                                                     | `30`         | Cloud poll interval in seconds while local mode is not active                                                |

## Install

In the Matterbridge frontend, open **Install plugins**, enter `matterbridge-fujitsu-fglair` and install it, then restart Matterbridge and fill in the plugin configuration (FGLair account and region).

From a terminal: `npm install -g matterbridge-fujitsu-fglair --omit=dev`, then `matterbridge -add matterbridge-fujitsu-fglair`.

## Tested

Tested on one unit with Matterbridge 3.11.7 and Apple Home, in local (LAN) mode: key exchange and local session, Heat, Off, set temperature, fan speed (with `fanAutoAsMedium`) and the Economy switch.

Not tested against a real unit yet:

- The cloud write path (`POST /apiv1/properties/{key}/datapoints.json`) and the token refresh body (`{ "user": { "refresh_token": ... } }`): the plugin only uses them when the local session is down.
- The Powerful switch and the Energy saving fan switch. The Energy saving fan property name (`energy_save_fan` / `energy_saving_fan`) is a guess: the switch is only added when the unit lists such a property.
- Cool, Dry, Fan only and Auto.
- Whether cloud property values are fresh when the unit is used from the remote control.

Apple Home sends Cool when Auto is picked on a Room Air Conditioner (`airConditioner`); Auto works with `thermostat`.

## Development

```bash
npm install
npm run link        # links the globally linked matterbridge
npm run build
npm run typecheck
npm test
npm run lint
```

## License

Apache-2.0. Contains code ported from homebridge-fujitsu-hvac (MIT, Copyright (c) 2022 Daniel Hyckenberg): see [NOTICE](NOTICE).
