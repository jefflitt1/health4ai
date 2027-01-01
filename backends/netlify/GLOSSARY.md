# health4ai

Moves people's Apple Health and CPAP data into storage they own, so an AI client can query it.

## People and places

**Person**:
Anyone whose health data a Deployment holds.
_Avoid_: User, tenant, account, customer

**Owner**:
The Person who created and runs a Deployment.
_Avoid_: Admin, operator

**Deployment**:
One copy of the Netlify template running on the Owner's Netlify account.
_Avoid_: Instance, hosted tier, server

**Destination**:
Where the iOS app sends data: a Supabase project, a Google Sheet, or a Deployment.
_Avoid_: Backend, connection type, sink

## Access

**Device key**:
A revocable secret a Deployment issues to one device so it can send or read one Person's data.
_Avoid_: API key, token, password

**Setup secret**:
The secret a Deployment generates on its first deploy and keeps in its database; the Owner reads it with their Netlify login and needs it to issue or revoke Device keys.
_Avoid_: Admin password, master key

## Health data

**Sample**:
One reading of one metric, from one source device, starting at one instant.
_Avoid_: Record, row, data point

**Merged hour**:
One UTC hour's total of an activity metric across every device, which replaces that hour's per-device Samples so the same steps are not counted twice.
_Avoid_: Aggregate, rollup

**Daily summary**:
One day's rollup of one metric, with day boundaries in the Person's time zone.
_Avoid_: Daily aggregate

**Large leak**:
Mask leak above 24 L/min, the level ResMed treats as more than a mask should leak.
_Avoid_: High leak, mask leak alert

**Night**:
One sleep period from noon to noon, from any source (a sleep tracker or CPAP), dated by the evening it began: sleep that starts before noon belongs to the previous date. The noon is the Machine clock's for CPAP and the Deployment's time zone's for a sleep tracker. A CPAP card import stores each Night's summary Samples from its first mask-on, with the date in `metadata.night`.
_Avoid_: Day, session

**Machine clock**:
The time a CPAP machine keeps: a fixed offset from UTC that does not follow daylight time, so in summer it can read an hour behind local time.
_Avoid_: Machine time zone

**Latest Night**:
A Person's most recent Night with sleep tracker or CPAP data. It is "last night" only when it is dated yesterday in the Deployment's time zone.
_Avoid_: Last night (for a Latest Night dated earlier than yesterday)
