# HVAC Chilled Water SCADA

A web-based SCADA for a two-chiller water-cooled chiller plant. The plant logic runs in a **Siemens S7-1500 PLC program (TIA Portal V21)**, simulated with **PLCSIM Advanced V8.0**. A small **Node.js gateway** connects to the PLC over **OPC UA**, stores history in **SQLite**, and serves a live browser dashboard with role-based access control.

![Dashboard](docs/dashboard.png)

> **Simulation project.** The PLC includes a process simulator (temperatures, flows, power, basin level), so the whole plant can be run and tested without hardware. See [Security notes](#security-notes) before exposing it to a real network.

## Contents

- [Features](#features)
- [How it fits together](#how-it-fits-together)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [PLC and OPC UA setup](#plc-and-opc-ua-setup)
- [Configuration](#configuration)
- [Users and roles](#users-and-roles)
- [The dashboard](#the-dashboard)
- [PLC program](#plc-program)
- [Fault and trip tests](#fault-and-trip-tests)
- [PLC tag reference](#plc-tag-reference-db_chillerplant)
- [HTTP and WebSocket API](#http-and-websocket-api)
- [Data and history](#data-and-history)
- [Admin tools](#admin-tools)
- [Project structure](#project-structure)
- [Development](#development)
- [Security notes](#security-notes)
- [Troubleshooting](#troubleshooting)

## Features

- **Live plant mimic.** Animated CW and CHW piping (moving beads mean flow), chillers, pumps, cooling towers, basin level and AHU load, with live process variables, hydraulics, performance figures and sequencer state.
- **Full plant control from the browser.** Start, stop, plant stop, emergency stop and reset; setpoints (CHW, CW, differential pressure, building load, wet bulb); manual chiller staging; basin makeup and drain; and fault and protection reset.
- **Automatic sequencing.** Lead/lag chiller staging, pump and tower start-up, orderly shutdown, fault failover, and start inhibit when no tower or chiller is available.
- **Chiller protection.** Latched trips for high discharge or condenser temperature, low evaporator temperature and overload, each with its own reset.
- **Alarms.** An active-alarm panel with 14 alarm conditions (see [Alarms](#alarms)).
- **Telemetry and trends.** Live charts of the last two minutes.
- **History.** Edge-triggered event log and deadband-filtered analog trends stored in SQLite, browsable over any time range, with Excel export and a continuously updated live workbook.
- **Diagnostic mode.** Every tag change in a live feed, PID and timer internals that normal users never see, and a one-click copyable report.
- **Authentication and role-based access.** Five roles, bcrypt password hashing, login throttling, forced password change for temporary passwords, an in-app forgot-password workflow, and an audit log of every write and account change.
- **User management page.** Create, edit, deactivate and delete accounts, issue temporary passwords, answer password-reset requests, and see who is online right now.
- **Self-contained front end.** Tailwind CSS is pre-built and Chart.js and Lucide are served from `node_modules`, so the dashboard works without internet access.

## How it fits together

```
 TIA Portal project  ──download──▶  PLCSIM Advanced V8.0 (S7-1500 instance)
                                            │  OPC UA server  (opc.tcp://<ip>:4840)
                                            ▼
 Browser  ◀── HTTP + WebSocket ──▶  Node.js gateway (server.js, port 3000)
 (dashboard)                          ├─ node-opcua client: bulk read + subscription (500 ms)
                                      ├─ SQLite  history.db: users, audit_log, events, trend
                                      ├─ Excel   HVAC_Plant01_History_Live.xlsx (rebuilt every 30 s)
                                      └─ Express: sessions, roles, REST API
```

The gateway reads the whole `DB_Chillerplant` data block once, then subscribes to changes and pushes them to the browser over a WebSocket. Writes from the browser go back through the gateway, which checks the signed-in user's role before touching the PLC. A 2-second heartbeat read supervises the PLC link, so the mimic never looks alive when the PLC connection has actually dropped.

## Requirements

- **Node.js 22 or newer** (required by `better-sqlite3` 13; pinned in `package.json` under `engines`).
- **Siemens TIA Portal V21** and **PLCSIM Advanced V8.0** to run the PLC program (or any S7-1500 with OPC UA enabled).
- A modern browser.

## Quick start

```bash
# 1. Install dependencies
npm install

# 2. Create your .env from the template (Windows: copy .env.example .env)
cp .env.example .env
```

Edit `.env`: set `OPC_URL` to your PLC and give `SESSION_SECRET` a long random value. Generate one with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

```bash
# 3. Create your first user (run from the project root)
node create-user.js

# 4. Start the gateway
npm start
```

Open <http://localhost:3000> and sign in. The PLC must be running and reachable (see the next section); if it isn't, the gateway keeps retrying and the dashboard shows the link as down.

## PLC and OPC UA setup

1. Open the TIA Portal project and, if you are rebuilding it, add both source files as external sources and generate the blocks from them: first `DB_Chillerplant.txt` (the data block every other block reads and writes), then `Plant_PLC_Logic_TIA-V21.scl`. The [tag reference](#plc-tag-reference-db_chillerplant) below lists every member of the data block.
2. Keep `DB_Chillerplant` **non-optimized** (`S7_Optimized_Access := 'FALSE'`) and its tags visible to OPC UA.
3. In the CPU properties, **activate the OPC UA server**. The gateway connects with **no security** and an **anonymous session**, so enable the "No security" endpoint and **guest authentication**.
4. Start a **PLCSIM Advanced V8.0** instance, give it an IP address on a network adapter your PC can reach (for example the PLCSIM virtual Ethernet adapter), download the project to it and set it to **RUN**.
5. Put the instance address in `.env`:

   ```
   OPC_URL=opc.tcp://192.168.0.5:4840
   ```

The gateway finds the S7 namespace by URI (`simatic-s7-opcua`) and falls back to `ns=3`. Node IDs look like `ns=3;s="DB_Chillerplant"."ChwSupplyTemp"`. Tags the PLC does not expose are skipped at start-up with a log message instead of stopping the gateway.

## Configuration

Settings are read from `.env` (never commit it; only `.env.example` belongs in Git).

| Variable | Default | Purpose |
|---|---|---|
| `SESSION_SECRET` | none (**required**) | Signs session cookies. The server refuses to start without it. |
| `OPC_URL` | `opc.tcp://192.168.0.5:4840` | OPC UA endpoint of the PLC or PLCSIM Advanced instance. |
| `HISTORY_DB_PATH` | `history.db` next to `server.js` | SQLite file for users, audit log, events and trends. |
| `LIVE_HISTORY_XLSX_PATH` | `HVAC_Plant01_History_Live.xlsx` next to `server.js` | Location of the continuously updated workbook. |
| `LIVE_XLSX_WINDOW_DAYS` | `60` | How many days of history the live workbook holds. |
| `TREND_RETENTION_DAYS` | `90` | Analog trend rows older than this are pruned. |
| `EVENT_RETENTION_DAYS` | `180` | Event rows older than this are pruned. |
| `LOGIN_ATTEMPT_MAX` | `5` | Failed sign-ins allowed per username and address within the window. |
| `LOGIN_ATTEMPT_WINDOW_MS` | `900000` | Window for counting failed sign-ins (15 min). |
| `LOGIN_LOCKOUT_MS` | `900000` | How long a locked-out account waits (15 min). |
| `RESET_RATE_MAX` / `RESET_RATE_WINDOW_MS` | `5` / `900000` | Rate limit on public forgot-password requests. |
| `NODE_ENV` | unset | Set to `production` only behind **HTTPS**: it makes the session cookie `Secure`, so it will not work over plain HTTP. |

The HTTP port is currently fixed at **3000** in `server.js` (`server.listen(3000, ...)`); a `PORT` variable is not read.

## Users and roles

There is no built-in default account. Create the first one with [`create-user.js`](#admin-tools), then manage everyone from **User Management** in the user menu.

![Sign-in page](docs/login.png)

| Role | Tabs and pages | Can write to the PLC |
|---|---|---|
| `viewer` | Process Overview, Telemetry & Trends, History | Nothing (read-only) |
| `operator` | Process Overview | Start / stop / plant stop / E-stop and reset, manual chiller staging, occupied mode, basin intake auto and manual |
| `engineer` | Process Overview, Telemetry & Trends, History | Everything an operator can, plus setpoints (CHW, CW, differential pressure, building load), protection resets, wet bulb, evaporation multiplier, makeup valve fault, basin drain |
| `admin` | All tabs including Diagnostic, User Management, password-reset requests | Any tag |
| `developer` | Same as admin | Any tag |

Every request re-reads the account from the database. Deactivating, deleting or changing the role of a user therefore takes effect immediately, not when their 8-hour session expires. The tab buttons you see are filtered by your role, and the server enforces the same rules independently: a write to a tag your role may not touch is refused with `403` and recorded in the audit log.

**Passwords.** Stored as bcrypt hashes (cost 12). Minimum 8 characters, maximum 72 bytes. A temporary password forces the user to choose their own at next sign-in.

**Forgot password.** The login page sends a request (username and email) to the gateway. No email is sent. Admins and developers see it as an in-app notification, check it is genuine, and hand the person a one-time temporary password directly.

**Who is online.** The User Management table has a Presence column and an "Online now" counter. A user counts as online while their dashboard is open or they made a request in the last two minutes; otherwise it shows when they were last seen. This resets when the gateway restarts.

![User Management page](docs/user-management.png)

## The dashboard

| Tab | Who | What it shows |
|---|---|---|
| **Process Overview** | all roles | The plant mimic, command bar, setpoint boxes, process variables, CHW hydraulics, performance, sequencer state and active alarms. |
| **Telemetry & Trends** | viewer, engineer, admin, developer | Live charts (two minutes at 2-second sampling). |
| **History** | viewer, engineer, admin, developer | Event log, analog trends over any range, Excel export. |
| **Diagnostic** | admin, developer | Unfiltered live tag-change feed, PID and timer internals from the instance DBs, full tag snapshot, copyable report. |

The setpoint boxes in the command bar reject out-of-range values. The gateway checks every write against the same limits and the PLC clamps them again, so a bad value is stopped even if one layer is bypassed.

**Telemetry & Trends**

![Telemetry & Trends tab](docs/telemetry.png)

**History**

![History tab](docs/history.png)

**Diagnostic**

![Diagnostic tab](docs/diagnostic.png)

### Alarms

High CHW temp, high CW supply temp, low CHW flow, chiller 1 fault, chiller 2 fault, CHW pump 1 and 2 fault, CW pump 1 and 2 fault, cooling tower 1 and 2 fault, low basin level (below 20 %), basin critical (below 10 %), and basin run-dry trip (below 5 %).

## PLC program

Source: `Plant_PLC_Logic_TIA-V21.scl` (TIA Portal V21). All blocks are called from the `Main` OB, and everything the SCADA reads or writes lives in `DB_Chillerplant`.

![Main OB1 in TIA Portal](docs/plc-main.png)

| Block | Purpose |
|---|---|
| `Main` (OB1) | Calls every block in order each scan. |
| `FB_ChillerSequencer` | Plant state machine, lead/lag staging, fault failover, shutdown, start inhibit and manual chiller staging. |
| `FB_ChillerProtection` | One instance per chiller (rated 90 kW). Latched high-discharge/condenser, low-evaporator and overload trips. |
| `FB_ChwTempControl` | Shared CHW supply-temperature PI controller (with load feed-forward). The total demand is split across the running chillers. |
| `FB_CoolingTower` | Fan demand follows how far CW supply is above its setpoint: 20 % at or below it, rising to 100 % at setpoint + 5 K. Per-tower fan fault handling. |
| `FB_CoolingTowerBasin` | Basin level, evaporation, makeup intake, drain and run-dry protection. Also writes the scan time. |
| `FB_CwPumpStage` | CW pump two-speed staging on cooling load, with hysteresis. |
| `FB_PumpVFD` | Differential pressure to CHW pump VFD speed (feed-forward plus proportional correction). |
| `FB_EnergyMeter` | Plant power, accumulated energy (kWh), COP and cooling load. |
| `FC_AlarmHandler` | Centralized alarm logic. |
| `FC_ProcessSimulator` | Simulates temperatures, flows, power and the building load, so the plant runs without hardware. |
| `FC_SetpointLimits` | Called first in `Main`. Clamps the operator setpoints to their allowed ranges as a last line of defence. |

### Sequencer states

| State | Name | Meaning |
|---|---|---|
| 0 | OFF | Plant stopped. |
| 1 | PUMPS STARTING | Pumps and towers start first. |
| 2 | CHILLER 1 STARTING | Lead chiller is starting. |
| 3 | CHILLER 1 ONLY | Chiller 1 running as lead; Chiller 2 stages in after it has been fully loaded for 15 s. |
| 4 | BOTH CHILLERS | Both chillers running (staged up when the running chiller is fully loaded). |
| 5 | SHUTDOWN | Orderly shutdown sequence (also used for fault shutdown). |
| 6 | CHILLER 2 ONLY | Chiller 2 carries the plant alone (Chiller 1 faulted, or Chiller 2 was running when manual staging returned to AUTO). Chiller 1 stages in after Chiller 2 has been fully loaded for 15 s, if it is available. |

If both chillers fault, the plant goes through the fault shutdown. A start is refused while both tower fans are faulted or both chillers are unavailable; `StartBlockReason` reports which (1 = both CT fans faulted, 2 = both chillers unavailable).

**Manual staging.** With **Chiller Staging** set to MANUAL, the operator chooses which chillers run and the sequencer's automatic lag staging is bypassed. The state number is not updated in this mode, so the dashboard shows `MANUAL STAGING` and the selected chillers instead. If only one chiller is selected and the shared demand is pinned at 100 %, the badge adds `AT FULL CAPACITY` and whether the other chiller is `AVAILABLE` or `UNAVAILABLE` (its own fault or its pump set's fault). A faulted chiller cannot be selected: its button is disabled and red, and the PLC clears the selection of any chiller that faults (so it does not restart by itself after a fault reset). This is a status hint only, not an alarm, and the plant does not override the operator's selection while a selected chiller can run. If no selected chiller can run (every selected chiller is faulted), staging drops back to AUTO: the sequencer then fails over to the healthy chiller (State 6 or 3). If both chillers are faulted, whatever the selection, the plant goes through the same orderly fault shutdown as in AUTO. Equipment protections stay active in manual mode.

### Chiller protection

| Trip | Condition |
|---|---|
| High discharge / condenser | Discharge temperature above 60 °C, or CW supply above 42 °C, sustained for 15 s |
| Low evaporator | CHW supply temperature below 5 °C, sustained for 10 s |
| Overload | Chiller power above 97 % of its rating while CW supply is above 35 °C, sustained for 30 s (full load alone never trips it) |

Trips are latched; each chiller has its own `ProtectionReset` command, and the diagnostic flags (`ChN_HighDischargeTrip`, `ChN_LowEvapTrip`, `ChN_OverloadTrip`) show which one fired.

### Cooling tower basin

Both towers share one basin. Level below 20 % raises a low-level alarm, below 10 % a critical alarm, and below 5 % a run-dry trip that stops the plant. Makeup is automatic or manual; `MakeupValveFault` simulates a stuck makeup valve that stays shut in both AUTO and MANUAL until the fault is cleared, and `EvapRateMultiplier` speeds up evaporation for testing (for example 20 drains the basin in a few seconds).

## Fault and trip tests

Protection and interlock behavior was tested on PLCSIM: E-Stop, basin run-dry, high discharge, overload, pump, fan and chiller faults, and alarm limits. See [docs/fault-tests.md](docs/fault-tests.md) for procedures and expected results.

## PLC tag reference (`DB_Chillerplant`)

91 tags, defined in `DB_Chillerplant.txt`. The data block is non-optimized so the gateway can address each member by name. Tags with no listed start value start at `0` / `FALSE`.

#### Plant control and sequencer (14)

| Tag | Type | Start | Description |
|---|---|---|---|
| `PlantEnable` | Bool | FALSE | Master ON |
| `PlantStop` | Bool | FALSE | Master OFF |
| `StartBlockReason` | Int | 0 | START refused: 0=none, 1=both CT fans faulted, 2=both chillers unavailable. |
| `ManualChillerSelect` | Bool | FALSE | Manual chiller selection mode |
| `ManualCh1_Select` | Bool | FALSE | When ManualChillerSelect=TRUE, forces Ch1 on/off |
| `ManualCh2_Select` | Bool | FALSE | When ManualChillerSelect=TRUE, forces Ch2 on/off |
| `EStop_Active` | Bool | FALSE | Emergency stop currently engaged (status) |
| `EStop_Reset` | Bool | FALSE | Operator pressed reset (command, momentary) |
| `ShutdownRemaining_S` | Real | 0.0 | Seconds remaining in shutdown sequence |
| `UnloadRemaining_S` | Real | 0.0 | Seconds remaining before lag chiller de-stages |
| `LoadRemaining_S` | Real | 0.0 | Seconds remaining before lag chiller stages |
| `ManualIdleRemaining_S` | Real | 0.0 | Countdown to auto-revert (s) |
| `ScanTime_s` | Real | 0.0 | OB1 scan time (s), written by FB_CoolingTowerBasin |
| `OccupiedMode` | Bool | FALSE | Occupied/Unoccupied |

#### Chiller 1 (12)

| Tag | Type | Start | Description |
|---|---|---|---|
| `Ch1_Run` | Bool | FALSE | Chiller 1 Running status |
| `Ch1_Fault` | Bool | FALSE | Chiller 1 fault (latched) |
| `Ch1_Loaded` | Bool | FALSE | Chiller 1 fully loaded |
| `Ch1_kW` | Real | 0.0 | Power (kW) |
| `Ch1_COP` | Real | 0.0 | COP value. Reserved: no PLC block writes it yet, so the dashboard shows "—" (use `PlantCOP`) |
| `Ch1_IsolValve` | Bool | FALSE | Chiller 1 Isolation Valve |
| `Ch1_DischargeTemp` | Real | 0.0 | Estimated condenser discharge temperature (°C) |
| `Ch1_ProtectionReset` | Bool | FALSE | Pulse TRUE to clear a latched protection trip |
| `Ch1_HighDischargeTrip` | Bool | FALSE | Diagnostic: high discharge temp trip fired |
| `Ch1_LowEvapTrip` | Bool | FALSE | Diagnostic: low evap temp trip fired |
| `Ch1_OverloadTrip` | Bool | FALSE | Diagnostic: overload trip fired |
| `Ch1_CapacityPct` | Real | 0.0 | Chiller 1 PID capacity output (0-100%) |

#### Chiller 2 (12)

| Tag | Type | Start | Description |
|---|---|---|---|
| `Ch2_Run` | Bool | FALSE | Chiller 2 Running status |
| `Ch2_Fault` | Bool | FALSE | Chiller 2 fault (latched) |
| `Ch2_Loaded` | Bool | FALSE | Chiller 2 fully loaded |
| `Ch2_kW` | Real | 0.0 | Power (kW) |
| `Ch2_COP` | Real | 0.0 | COP value. Reserved: no PLC block writes it yet, so the dashboard shows "—" (use `PlantCOP`) |
| `Ch2_DischargeTemp` | Real | 0.0 | Estimated condenser discharge temperature (°C) |
| `Ch2_ProtectionReset` | Bool | FALSE | Pulse TRUE to clear a latched protection trip |
| `Ch2_HighDischargeTrip` | Bool | FALSE | Diagnostic: high discharge temp trip fired |
| `Ch2_LowEvapTrip` | Bool | FALSE | Diagnostic: low evap temp trip fired |
| `Ch2_OverloadTrip` | Bool | FALSE | Diagnostic: overload trip fired |
| `Ch2_CapacityPct` | Real | 0.0 | Chiller 2 PID capacity output (0-100%) |
| `Ch2_IsolValve` | Bool | FALSE | Chiller 2 Isolation Valve |

#### Chilled water loop (16)

| Tag | Type | Start | Description |
|---|---|---|---|
| `ChwSupply_SP` | Real | 7.0 | CHW Supply Setpoint (°C) |
| `EffectiveChwSP` | Real | 7.0 | Effective CHW setpoint (ChwSupply_SP + unoccupied setback), computed in `Main` (OB1) |
| `ChwDeltaT` | Real | 0.0 | CHW delta-T (Return - Supply), load-scaled |
| `ChwP1_Run` | Bool | FALSE | CHW Pump 1 Run |
| `ChwP1_Fault` | Bool | FALSE | CHW Pump 1 Fault |
| `ChwP1_Speed` | Real | 0.0 | CHW pump 1 VFD speed (%) |
| `ChwSupplyTemp` | Real | 12.0 | Chilled Water Supply Temp (°C) |
| `ChwReturnTemp` | Real | 12.0 | Chilled Water Return Temp (°C) |
| `ChwFlowRate` | Real | 0.0 | Flow Rate (L/s) |
| `ChwDiffPressure` | Real | 0.0 | Diff Pressure (kPa) |
| `ChwP2_Run` | Bool | FALSE | CHW Pump 2 Run |
| `ChwP2_Fault` | Bool | FALSE | CHW Pump 2 Fault |
| `TotalDemandPct` | Real | 0.0 | Shared PI total demand, split across running chillers (%) |
| `BuildingLoad_kW` | Real | 0.0 | Simulated building heat gain, operator-adjustable, drives CHW supply temp up against chiller cooling |
| `BypassValve_Pos` | Real | 0.0 | CHW bypass valve position (%). Reserved: not used by the PLC logic or the gateway yet |
| `DiffPress_SP` | Real | 150.0 | Diff Pressure Setpoint (kPa) |

#### Condenser water loop and cooling towers (15)

| Tag | Type | Start | Description |
|---|---|---|---|
| `CwSupply_SP` | Real | 29.0 | CW supply setpoint (°C) |
| `CwP1_Run` | Bool | FALSE | CW Pump 1 Run |
| `CwP1_Fault` | Bool | FALSE | CW Pump 1 Fault |
| `CwP1_Speed` | Real | 0.0 | CW Pump 1 VFD Speed 0-100% |
| `CwSupplyTemp` | Real | 32.0 | Condenser Water Supply Temp (°C) |
| `CwReturnTemp` | Real | 37.0 | Condenser Water Return Temp (°C) |
| `CwP2_Run` | Bool | FALSE | CW pump 2 run |
| `CwP2_Fault` | Bool | FALSE | CW pump 2 fault |
| `CT1_FanRun` | Bool | FALSE | CT Fan 1 Run |
| `CT1_FanSpeed` | Real | 0.0 | CT Fan 1 VFD Speed % |
| `CT1_FanFault` | Bool | FALSE | Cooling tower 1 fan fault |
| `CT2_FanRun` | Bool | FALSE | CT Fan 2 Run |
| `CT2_FanSpeed` | Real | 0.0 | CT Fan 2 VFD Speed % |
| `CT2_FanFault` | Bool | FALSE | Cooling tower 2 fan fault |
| `OutdoorWetBulb` | Real | 28.0 | Outdoor Wet Bulb Temp (°C) |

#### Cooling tower basin (8)

| Tag | Type | Start | Description |
|---|---|---|---|
| `CwBasinLevel_pct` | Real | 100.0 | CW loop tower basin level (0-100%), shared by both towers |
| `EvapRateMultiplier` | Real | 1.0 | Test speed-up for basin evaporation (1.0 = normal, e.g. 20.0 = ~8s full drain under fault) |
| `BasinIntakeAuto` | Bool | TRUE | Basin Auto Intake Valve |
| `BasinIntakeManualOpen` | Bool | FALSE | Basin Manual Intake Valve |
| `BasinIntakeValveOpen` | Bool | FALSE | Basin Intake Valve |
| `BasinDrainOpen` | Bool | FALSE | Basin Drain Valve For Maintenance |
| `BasinDrainRate_pctps` | Real | 5.0 | Basin drain rate (%/s) |
| `MakeupValveFault` | Bool | FALSE | Simulated makeup float-valve failure - disables basin refill |

#### Alarms (10)

| Tag | Type | Start | Description |
|---|---|---|---|
| `Alm_HighChwTemp` | Bool | FALSE | CHW temperature too high |
| `Alm_LowChwFlow` | Bool | FALSE | CHW flow too low |
| `Alm_HighCwSupplyTemp` | Bool | FALSE | CW supply temperature high |
| `Alm_Ch1Fault` | Bool | FALSE | Chiller 1 fault alarm |
| `Alm_Ch2Fault` | Bool | FALSE | Chiller 2 fault alarm |
| `Alm_Pump1Fault` | Bool | FALSE | CHW/CW pump 1 fault |
| `Alm_Pump2Fault` | Bool | FALSE | CHW/CW pump 2 fault |
| `Alm_CriticalBasinLevel` | Bool | FALSE | Basin critical level (below 10 %) |
| `Alm_LowBasinLevel` | Bool | FALSE | Basin low-level alarm (below 20 %) |
| `Alm_BasinRunDryTrip` | Bool | FALSE | Basin below 5 %: run-dry trip stops the plant |

#### Energy and performance (4)

| Tag | Type | Start | Description |
|---|---|---|---|
| `TotalPlant_kW` | Real | 0.0 | Total plant power (kW) |
| `TotalPlant_kWh` | Real | 0.0 | Accumulated energy (kWh) |
| `PlantCOP` | Real | 0.0 | Overall plant COP |
| `CoolingLoad_kW` | Real | 0.0 | Cooling load (kW) |


The Diagnostic tab also reads internal members of instance DBs (`FB_ChillerProtection_DB` and `_DB2` for the two chillers, and `FB_ChwTempControl_DB` for the CHW PI loop), plus the sequencer state. These are not part of `DB_Chillerplant`.

## HTTP and WebSocket API

All routes except the login page, `/auth/login`, `/auth/me` and `/auth/request-reset` need a signed-in session cookie. Permissions are listed where a route needs one.

| Route | Method | Permission | Purpose |
|---|---|---|---|
| `/auth/login` | POST | public | Sign in (throttled). |
| `/auth/logout` | POST | session | Sign out. |
| `/auth/me` | GET | public | Current user, or 401. |
| `/auth/change-password` | POST | session | Change own password. |
| `/auth/request-reset` | POST | public, rate-limited | Forgot-password request. |
| `/auth/pending-resets` | GET | `password_reset` | Open reset requests. |
| `/auth/pending-resets/:id/dismiss` | POST | `password_reset` | Dismiss a request. |
| `/api/users` | GET, POST | `user_management` | List and create users. |
| `/api/users/:id` | PATCH, DELETE | `user_management` | Edit, deactivate and delete. |
| `/api/users/:id/reset-password` | POST | `password_reset` | Issue a temporary password. |
| `/write` | POST | session + role's tag list | Write one tag: `{ tagName, value, dataType }`. Float values must be finite numbers and, for the setpoints, inside their limits; otherwise 400. |
| `/history/events` | GET | `history` | Event log. |
| `/history/trend` | GET | `history` | Analog trend data. |
| `/history/states` | GET | `history` | Plant state history. |
| `/history/tags` | GET | `history` | Tags available for trending. |
| `/history/export.xlsx` | GET | `history` | Download history as Excel. |
| `/history/live-status` | GET | session | Status of the live workbook. |
| `/diagnostic/snapshot` | GET | `diagnostic` | Latest value of every tracked tag. |
| `/diagnostic/feed` | GET | `diagnostic` | Recent unfiltered tag changes. |
| `/diagnostic/copy-report` | GET | `diagnostic` | Plain-text diagnostic report. |

The browser also holds a WebSocket to the gateway. It authenticates with the same session cookie, receives the full current state first and then every change as it happens, and can send writes (checked against the same role rules as `/write`). Sockets are closed when an account is deactivated or must change its password.

## Data and history

`history.db` (SQLite, WAL mode) holds five tables:

| Table | Content |
|---|---|
| `users` | Accounts: username, bcrypt hash, role, active flag, email, last login, must-change-password flag. |
| `audit_log` | Every tag write, denied write, sign-in and sign-out, and account change, with the user and address. |
| `password_reset_requests` | Forgot-password requests and their status. |
| `events` | State changes only (alarms, faults, run/stop, mode changes). The "what happened at 2:47 am" log. |
| `trend` | Analog history, deadband-filtered so a row is written only when a value has moved enough to matter. |

Old rows are pruned according to `TREND_RETENTION_DAYS` and `EVENT_RETENTION_DAYS`.

SQLite is the source of truth. `HVAC_Plant01_History_Live.xlsx` is rebuilt from it every 30 seconds (written to a temp file and renamed, so a crash can never leave a corrupt workbook) and always holds the last `LIVE_XLSX_WINDOW_DAYS` days. The History tab can also export any range on demand.

## Admin tools

Both scripts run from the project root and work directly on `history.db`.

```bash
node create-user.js        # prompts for username, password (masked) and role
```

`reset-password.js` is a password recovery tool for when nobody can sign in. It resets one account (picked from a list, so you don't need to remember the username) or every account at once with unique temporary passwords, and it logs each reset to the audit log. It is listed in `.gitignore` so it stays on the gateway machine and is not published; keep your own copy.

```bash
node reset-password.js                 # interactive menu
node reset-password.js --list          # list accounts
node reset-password.js --user <name>   # reset one account
node reset-password.js --all           # reset every account
```

## Project structure

```
.
├── server.js                      # gateway: OPC UA, REST, WebSocket, auth, history
├── create-user.js                 # first-user / extra-user CLI
├── reset-password.js              # password recovery CLI (git-ignored)
├── package.json
├── package-lock.json
├── tailwind.config.js
├── .env.example                   # copy to .env (never commit .env)
├── .gitignore
├── LICENSE
├── README.md
├── plc/
│   ├── Plant_PLC_Logic_TIA-V21.scl  # PLC program source (TIA Portal V21)
│   └── DB_Chillerplant.txt          # PLC data block source: every tag the gateway reads or writes
├── public/
│   ├── index.html                 # dashboard (Process Overview, Telemetry, History, Diagnostic)
│   ├── login.html / login.js      # sign-in page
│   ├── user-management.html       # user administration
│   └── tailwind.css               # built CSS (generated, committed)
├── src/
│   └── tailwind-input.css         # Tailwind entry file
└── docs/                          # screenshots used in this README
    ├── fault-tests.md               # fault, trip and alarm test procedures
    ├── dashboard.png
    ├── telemetry.png
    ├── history.png
    ├── diagnostic.png
    ├── login.png
    ├── user-management.png
    └── plc-main.png
```

Created at run time and listed in `.gitignore`: `history.db` (with `-wal` and `-shm`), `HVAC_Plant01_History_Live.xlsx` and `node_modules/`.

## Development

```bash
npm run dev          # start with nodemon (restarts on change)
npm run build:css    # rebuild public/tailwind.css after adding or changing Tailwind classes
```

Tailwind scans `public/**/*.{html,js}`, including classes built inside `<script>` blocks and `login.js`, so rebuild the CSS after adding any new class.

**Adding a PLC tag.** Add the member to `DB_Chillerplant`, add it to the gateway's tag list in `server.js` so it is read and pushed to the browser, and, if the browser may write it, add it to the relevant role in `ROLE_WRITE_TAGS`.

## Security notes

- **Built for a simulation or a trusted LAN.** The OPC UA connection uses no security and an anonymous session, and the dashboard is served over plain HTTP. Before using this on a real plant network, enable OPC UA encryption and certificates, and put the gateway behind HTTPS with `NODE_ENV=production`.
- **Never commit `.env`.** It holds `SESSION_SECRET`. `.env`, `*.db`, `*.xlsx` and logs are already in `.gitignore`.
- **Sessions are held in the gateway's memory.** Restarting the gateway signs everyone out and clears login lockouts.
- **Every write is audited.** Allowed, denied and out-of-range (rejected) writes are recorded with the user, tag, value and address.
- Passwords are never stored in plain text and are never shown again after a temporary password is issued.

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Gateway exits with "SESSION_SECRET is missing" | Create `.env` from `.env.example` and set a long random `SESSION_SECRET`. |
| Dashboard shows the PLC link down | PLCSIM Advanced instance not in RUN, wrong `OPC_URL`, OPC UA server not activated, or guest authentication / "No security" not enabled. |
| Gateway logs that a tag was skipped | The tag is missing from `DB_Chillerplant` or is not visible to OPC UA. Compare it with the tag reference. |
| Cannot sign in over HTTP with `NODE_ENV=production` | The session cookie is `Secure` in production. Use HTTPS, or leave `NODE_ENV` unset for local use. |
| Locked out after failed sign-ins | Wait for the lockout window (15 min by default) or restart the gateway. |
| A tab or button is missing | Your role doesn't have that permission. See [Users and roles](#users-and-roles). |
| Tailwind classes have no effect | Run `npm run build:css`. |

## License

MIT. See [LICENSE](LICENSE).
