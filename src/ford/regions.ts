/** FordPass regions. The table is from ha-fordpass `const.py` (Apache-2.0, see ../../NOTICE). */

/** Ford's user directory. It is the same for every region, so a user has the same id in all of them. */
export const DIRECTORY_ID = "4566605f-43a7-400a-946e-89cc9fdb0bd7";
export const CLIENT_ID = "09852200-05fd-41f6-8c21-d36d3497dc64";

const APP_NORTH_AMERICA = "BFE8C5ED-D687-4C19-A5DD-F92CDFC4503A";
const APP_EUROPE = "667D773E-1BDC-4139-8AD0-2B16474E8DC7";
const APP_ASIA_PACIFIC = "39CD6590-B1B9-42CB-BEF9-0DC1FDB96260";
const APP_AFRICA = "71AA9ED7-B26B-4C15-835E-9F35CC238561";
const APP_LINCOLN = "45133B88-0671-4AAF-B8D1-99E684ED4E45";
const FORD = "https://login.ford.com";

export interface Region {
  key: string;
  label: string;
  appId: string;
  locale: string;
  loginUrl: string;
  country: string;
  /** `fordapp`, or `lincolnapp` for Lincoln. */
  scheme: string;
  policy: string;
}

const region = (key: string, label: string, appId: string, locale: string, country: string, loginUrl = FORD): Region => ({
  key, label, appId, locale, country, loginUrl, scheme: "fordapp", policy: "B2C_1A_SignInSignUp_",
});

/** Brazil and Argentina are left out: ha-fordpass marks both as not working. */
export const REGIONS: readonly Region[] = [
  region("usa", "United States", APP_NORTH_AMERICA, "en-US", "USA"),
  region("can", "Canada", APP_NORTH_AMERICA, "en-CA", "CAN"),
  region("mex", "Mexico", APP_NORTH_AMERICA, "es-MX", "MEX"),
  region("gbr", "United Kingdom", APP_EUROPE, "en-GB", "GBR", "https://login.ford.co.uk"),
  region("deu", "Germany", APP_EUROPE, "de-DE", "DEU", "https://login.ford.de"),
  region("fra", "France", APP_EUROPE, "fr-FR", "FRA"),
  region("ita", "Italy", APP_EUROPE, "it-IT", "ITA"),
  region("esp", "Spain", APP_EUROPE, "es-ES", "ESP"),
  region("nld", "Netherlands", APP_EUROPE, "nl-NL", "NLD"),
  region("prt", "Portugal", APP_EUROPE, "pt-PT", "PRT"),
  region("dnk", "Denmark", APP_EUROPE, "da-DK", "DNK"),
  region("nor", "Norway", APP_EUROPE, "no-NO", "NOR", "https://login.ford.no"),
  region("pol", "Poland", APP_EUROPE, "pl-PL", "POL", "https://login.ford.pl"),
  region("rest_of_europe", "Rest of Europe", APP_EUROPE, "en-GB", "GBR"),
  region("aus", "Australia", APP_ASIA_PACIFIC, "en-AU", "AUS"),
  region("nzl", "New Zealand", APP_ASIA_PACIFIC, "en-NZ", "NZL"),
  region("zaf", "South Africa", APP_AFRICA, "en-ZA", "ZAF"),
  {
    ...region("lincoln_usa", "Lincoln (United States)", APP_LINCOLN, "en-US", "USA", "https://login.lincoln.com"),
    scheme: "lincolnapp", policy: "B2C_1A_SignInSignUp_Lincoln_",
  },
];

/** Where Ford's login service answers, for all regions. */
export const LOGIN_ORIGINS: ReadonlySet<string> = new Set(REGIONS.map((r) => new URL(r.loginUrl).origin));

export const findRegion = (key: string): Region | undefined => REGIONS.find((r) => r.key === key);

export const oauthUrl = (r: Region, leaf: "authorize" | "token"): string =>
  `${r.loginUrl}/${DIRECTORY_ID}/${r.policy}${r.locale}/oauth2/v2.0/${leaf}`;
