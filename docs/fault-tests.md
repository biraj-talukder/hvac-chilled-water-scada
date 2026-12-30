# Fault and trip tests

Procedures and expected results for the protection, interlock and alarm behavior of the HVAC chilled water plant. Tested on PLCSIM with the TIA Portal project in `plc/`. Back to the [README](../README.md).

Return to this baseline before each test: CHW SP 7, CW SP 29, Building Load 140, ΔP 150, Wet Bulb 28, Evap Rate 1.0, Drain CLOSED, Makeup Valve Normal and AUTO, plant running with both chillers on.

## From the dashboard

| Test | How | Expected | Clear |
|---|---|---|---|
| E-Stop | Press **E-STOP** | Everything stops, including pump 2 | Reset E-Stop, then START |
| Basin run-dry trip | Makeup Valve → Fault, Evap Rate → 20 (or open Drain at 5 %/s) | Low basin alarm (below 20 %), Critical (below 10 %), then trip at 5 % with E-Stop engaged | Makeup Normal, Evap 1.0, Drain CLOSED; level refills to 10 % or above and the latch clears. Reset E-Stop, then START |
| Start inhibit during the latch | Reset E-Stop while the basin is still low | E-Stop resets but nothing starts | As above |
| Makeup valve fault | Makeup Valve → Fault | The valve cannot be opened and a toast says so | Set Normal |
| High discharge trip | Wet Bulb → 40 (CW supply = wet bulb + 3 K = 43 °C, above 42 °C) | Both chillers trip about 15 s after CW passes 42 °C | Wet Bulb 28, then Reset Protection on each chiller |
| Overload trip | Manual staging, Chiller 1 only. Raise Building Load until Ch1 power exceeds 87.3 kW (97 % of 90 kW) and set Wet Bulb 34-36 (CW above 35 °C, below 42 °C) | Overload trip about 30 s later | Wet Bulb 28, Reset Protection |
| High CW supply alarm | Wet Bulb 36, low load | Alarm after 60 s with no trip (alarm limit is CW SP + 5 K; CW is about 39 °C) | Wet Bulb 28 |
| High CHW temp alarm | Building Load 200 with one chiller selected | Alarm after CHW supply stays above setpoint + 3 K for 30 s; clears below setpoint + 2.5 K | Restore load |

## From the TIA Portal watch table (PLCSIM online)

Modify the tag to TRUE.

| Test | Tag | Expected | Clear |
|---|---|---|---|
| Forced chiller fault | `Ch1_Fault` | Latches like a trip. Chiller 1 becomes unavailable and Chiller 2 takes over | Reset Protection |
| Both chillers lost | `Ch1_Fault` and `Ch2_Fault` | Orderly fault shutdown, no E-Stop. A later START is refused with `StartBlockReason` 2 | Reset both, then START |
| Pump fault | `ChwP1_Fault` or `CwP1_Fault` | Chiller 1 shows UNAVAILABLE and the pump alarm lights | Set back to FALSE (no reset button) |
| Cross-pump loss | `ChwP1_Fault` and `CwP2_Fault` | Both chillers unavailable, so shutdown and reason 2 | Set both back to FALSE |
| One tower fan | `CT1_FanFault` | Tower 2 takes over as lead | FALSE |
| Both tower fans | `CT1_FanFault` and `CT2_FanFault` | CW climbs and the chillers trip on high discharge. If idle, START is refused with reason 1 | FALSE, then Reset Protection |

## Special cases

- **Low evaporator trip** (CHW supply below 5 °C for 10 s). `FC_SetpointLimits` clamps the CHW setpoint to 6-15 °C, so the dashboard cannot reach it. For this one test, comment out the `"FC_SetpointLimits"();` call in OB1, write `ChwSupply_SP` = 4.5 in the watch table, and expect the trip after about 10 s. Restore the call afterwards.
- **Low CHW flow alarm** (flow below 10 L/s while a CHW pump runs). The simulator sets flow to 45 L/s whenever a CHW pump runs, so the alarm cannot be provoked normally. Modifying `ChwFlowRate` to 5 permanently, with the trigger at the end of the cycle, should hold it long enough for the alarm handler (which runs before the simulator) to see it. Untested.
