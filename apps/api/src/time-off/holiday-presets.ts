/**
 * Public-holiday presets for Time off (ticket #1432): Ukraine, the United States and the Philippines, 2026 to 2028.
 *
 * SHIPPED WITH THE APP, never fetched at run time: nothing here calls a third party. The days were copied, once, on 2026-12-16, from
 * the Nager.Date public-holiday dataset (https://date.nager.at, MIT licence; GET /api/v3/PublicHolidays/{year}/{country} for 2026, 2027
 * and 2028), keeping only NATIONWIDE days (`global: true`, type Public or Bank), de-duplicated by date, under their English names.
 * The United States days are the federal holidays on the day employees are off (Nager dates the OBSERVED day: 2026-07-03, 2027-07-05,
 * 2027-12-24 and 2027-12-31, which is New Year's Day 2028). State-only days (Good Friday in some states, ...) are NOT included.
 *
 * The copy was cross-checked against a second maintained dataset (the `date-holidays` npm package, 4.0.1, ISC/CC-BY-SA-4.0). WHERE THE
 * TWO DISAGREE THE DAY IS STILL SHIPPED AS NAGER LISTS IT, and the disagreement is written down here so a person can check it:
 *   Ukraine  - date-holidays dates Victory Day on 9 May and adds "replacement" working-day transfers (2 Jan, 9 Mar 2026, ...); Nager
 *              dates it 8 May (the Day of Remembrance and Victory, 2023 law). Neither lists 7 Jan (Christmas moved to 25 Dec in 2023).
 *              Orthodox Easter and Pentecost fall on Sundays; the following-Monday transfer is NOT modelled. Under martial law some of
 *              these days are not rest days at work; this preset lists the calendar's official holidays, and an admin removes any day
 *              the workplace works (`removed_holidays`).
 *   Philippines - date-holidays lists the Eid days and Easter Sunday; Nager lists Chinese New Year, Holy Saturday, 21 Aug, 31 Oct, 24
 *              and 31 Dec instead. The Philippines proclaims its SPECIAL non-working days one year ahead, so 2027 and 2028 here are
 *              projections of that pattern, and the Eid days (proclaimed days before) are in neither list. Treat the Philippines
 *              preset beyond 2026 as a starting point.
 *   United States - the two agree on every federal day; date-holidays also lists the Saturday itself (19 Jun 2027, 11 Nov 2028), which
 *              is not a working day anyway.
 * Anything this data gets wrong is fixed per person by adding or removing a single day; nothing else in Time off depends on it.
 *
 * To refresh or extend (a new year or country): re-run the two fetches above, update HOLIDAY_PRESETS and its `years`, and keep this note.
 */
import type { TimeOffCountry, TimeOffHolidayPreset } from '@storyos/schemas';

export const HOLIDAY_SOURCE = 'Nager.Date public-holiday dataset (date.nager.at, MIT), copied into the app on 2026-12-16; nationwide days only';

type Preset = Omit<TimeOffHolidayPreset, 'country' | 'source'>;

export const HOLIDAY_PRESETS: Record<TimeOffCountry, Preset> = {
  UA: {
    name: 'Ukraine',
    years: { from: 2026, to: 2028 },
    holidays: [
      { date: '2026-01-01', name: "New Year's Day" },
      { date: '2026-03-08', name: "International Women's Day" },
      { date: '2026-04-12', name: "Easter Sunday" },
      { date: '2026-05-01', name: "International Workers' Day" },
      { date: '2026-05-08', name: "Victory day over Nazism in World War II" },
      { date: '2026-05-31', name: "Pentecost" },
      { date: '2026-06-28', name: "Constitution Day" },
      { date: '2026-07-15', name: "Statehood Day" },
      { date: '2026-08-24', name: "Independence Day" },
      { date: '2026-10-01', name: "Defender of Ukraine Day" },
      { date: '2026-12-25', name: "Christmas Day" },
      { date: '2027-01-01', name: "New Year's Day" },
      { date: '2027-03-08', name: "International Women's Day" },
      { date: '2027-05-01', name: "International Workers' Day" },
      { date: '2027-05-02', name: "Easter Sunday" },
      { date: '2027-05-08', name: "Victory day over Nazism in World War II" },
      { date: '2027-06-20', name: "Pentecost" },
      { date: '2027-06-28', name: "Constitution Day" },
      { date: '2027-07-15', name: "Statehood Day" },
      { date: '2027-08-24', name: "Independence Day" },
      { date: '2027-10-01', name: "Defender of Ukraine Day" },
      { date: '2027-12-25', name: "Christmas Day" },
      { date: '2028-01-01', name: "New Year's Day" },
      { date: '2028-03-08', name: "International Women's Day" },
      { date: '2028-04-16', name: "Easter Sunday" },
      { date: '2028-05-01', name: "International Workers' Day" },
      { date: '2028-05-08', name: "Victory day over Nazism in World War II" },
      { date: '2028-06-04', name: "Pentecost" },
      { date: '2028-06-28', name: "Constitution Day" },
      { date: '2028-07-15', name: "Statehood Day" },
      { date: '2028-08-24', name: "Independence Day" },
      { date: '2028-10-01', name: "Defender of Ukraine Day" },
      { date: '2028-12-25', name: "Christmas Day" },
    ],
  },
  US: {
    name: 'United States',
    years: { from: 2026, to: 2028 },
    holidays: [
      { date: '2026-01-01', name: "New Year's Day" },
      { date: '2026-01-19', name: "Martin Luther King, Jr. Day" },
      { date: '2026-02-16', name: "Presidents Day" },
      { date: '2026-05-25', name: "Memorial Day" },
      { date: '2026-06-19', name: "Juneteenth National Independence Day" },
      { date: '2026-07-03', name: "Independence Day" },
      { date: '2026-09-07', name: "Labour Day" },
      { date: '2026-10-12', name: "Columbus Day" },
      { date: '2026-11-11', name: "Veterans Day" },
      { date: '2026-11-26', name: "Thanksgiving Day" },
      { date: '2026-12-25', name: "Christmas Day" },
      { date: '2027-01-01', name: "New Year's Day" },
      { date: '2027-01-18', name: "Martin Luther King, Jr. Day" },
      { date: '2027-02-15', name: "Presidents Day" },
      { date: '2027-05-31', name: "Memorial Day" },
      { date: '2027-06-18', name: "Juneteenth National Independence Day" },
      { date: '2027-07-05', name: "Independence Day" },
      { date: '2027-09-06', name: "Labour Day" },
      { date: '2027-10-11', name: "Columbus Day" },
      { date: '2027-11-11', name: "Veterans Day" },
      { date: '2027-11-25', name: "Thanksgiving Day" },
      { date: '2027-12-24', name: "Christmas Day" },
      { date: '2027-12-31', name: "New Year's Day" },
      { date: '2028-01-17', name: "Martin Luther King, Jr. Day" },
      { date: '2028-02-21', name: "Presidents Day" },
      { date: '2028-05-29', name: "Memorial Day" },
      { date: '2028-06-19', name: "Juneteenth National Independence Day" },
      { date: '2028-07-04', name: "Independence Day" },
      { date: '2028-09-04', name: "Labour Day" },
      { date: '2028-10-09', name: "Columbus Day" },
      { date: '2028-11-10', name: "Veterans Day" },
      { date: '2028-11-23', name: "Thanksgiving Day" },
      { date: '2028-12-25', name: "Christmas Day" },
    ],
  },
  PH: {
    name: 'Philippines',
    years: { from: 2026, to: 2028 },
    holidays: [
      { date: '2026-01-01', name: "New Year's Day" },
      { date: '2026-02-17', name: "Chinese New Year" },
      { date: '2026-04-02', name: "Maundy Thursday" },
      { date: '2026-04-03', name: "Good Friday" },
      { date: '2026-04-04', name: "Holy Saturday" },
      { date: '2026-04-09', name: "Day of Valor" },
      { date: '2026-05-01', name: "Labour Day" },
      { date: '2026-06-12', name: "Independence Day" },
      { date: '2026-08-21', name: "Ninoy Aquino Day" },
      { date: '2026-08-31', name: "National Heroes Day" },
      { date: '2026-10-31', name: "All Saints' Day Eve" },
      { date: '2026-11-01', name: "All Saints' Day" },
      { date: '2026-11-30', name: "Bonifacio Day" },
      { date: '2026-12-08', name: "Feast of the Immaculate Conception of Mary" },
      { date: '2026-12-24', name: "Christmas Eve" },
      { date: '2026-12-25', name: "Christmas Day" },
      { date: '2026-12-30', name: "Rizal Day" },
      { date: '2026-12-31', name: "Last Day of The Year" },
      { date: '2027-01-01', name: "New Year's Day" },
      { date: '2027-02-06', name: "Chinese New Year" },
      { date: '2027-03-25', name: "Maundy Thursday" },
      { date: '2027-03-26', name: "Good Friday" },
      { date: '2027-03-27', name: "Holy Saturday" },
      { date: '2027-04-09', name: "Day of Valor" },
      { date: '2027-05-01', name: "Labour Day" },
      { date: '2027-06-12', name: "Independence Day" },
      { date: '2027-08-21', name: "Ninoy Aquino Day" },
      { date: '2027-08-30', name: "National Heroes Day" },
      { date: '2027-10-31', name: "All Saints' Day Eve" },
      { date: '2027-11-01', name: "All Saints' Day" },
      { date: '2027-11-30', name: "Bonifacio Day" },
      { date: '2027-12-08', name: "Feast of the Immaculate Conception of Mary" },
      { date: '2027-12-24', name: "Christmas Eve" },
      { date: '2027-12-25', name: "Christmas Day" },
      { date: '2027-12-30', name: "Rizal Day" },
      { date: '2027-12-31', name: "Last Day of The Year" },
      { date: '2028-01-01', name: "New Year's Day" },
      { date: '2028-01-26', name: "Chinese New Year" },
      { date: '2028-04-09', name: "Day of Valor" },
      { date: '2028-04-13', name: "Maundy Thursday" },
      { date: '2028-04-14', name: "Good Friday" },
      { date: '2028-04-15', name: "Holy Saturday" },
      { date: '2028-05-01', name: "Labour Day" },
      { date: '2028-06-12', name: "Independence Day" },
      { date: '2028-08-21', name: "Ninoy Aquino Day" },
      { date: '2028-08-28', name: "National Heroes Day" },
      { date: '2028-10-31', name: "All Saints' Day Eve" },
      { date: '2028-11-01', name: "All Saints' Day" },
      { date: '2028-11-30', name: "Bonifacio Day" },
      { date: '2028-12-08', name: "Feast of the Immaculate Conception of Mary" },
      { date: '2028-12-24', name: "Christmas Eve" },
      { date: '2028-12-25', name: "Christmas Day" },
      { date: '2028-12-30', name: "Rizal Day" },
      { date: '2028-12-31', name: "Last Day of The Year" },
    ],
  },
};
