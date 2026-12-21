import { z } from "zod";

/** Pinned ISO 4217 list (BP-4, H-1); migrations check the same codes. */
const PACKED_CURRENCIES = [
  "AED:UAE Dirham|AFN:Afghan Afghani|ALL:Albanian Lek|AMD:Armenian Dram|ANG:Netherlands Antillean Guilder|AOA:Angolan Kwanza",
  "ARS:Argentine Peso|AUD:Australian Dollar|AWG:Aruban Florin|AZN:Azerbaijani Manat|BAM:Bosnia-Herzegovina Convertible Mark",
  "BBD:Barbadian Dollar|BDT:Bangladeshi Taka|BGN:Bulgarian Lev|BHD:Bahraini Dinar|BIF:Burundian Franc|BMD:Bermudian Dollar",
  "BND:Brunei Dollar|BOB:Bolivian Boliviano|BRL:Brazilian Real|BSD:Bahamian Dollar|BTN:Bhutanese Ngultrum|BWP:Botswana Pula",
  "BYN:Belarusian Ruble|BZD:Belize Dollar|CAD:Canadian Dollar|CDF:Congolese Franc|CHF:Swiss Franc|CLP:Chilean Peso|CNY:Chinese Yuan",
  "COP:Colombian Peso|CRC:Costa Rican Colon|CUC:Cuban Convertible Peso|CUP:Cuban Peso|CVE:Cape Verdean Escudo|CZK:Czech Koruna",
  "DJF:Djiboutian Franc|DKK:Danish Krone|DOP:Dominican Peso|DZD:Algerian Dinar|EGP:Egyptian Pound|ERN:Eritrean Nakfa|ETB:Ethiopian Birr",
  "EUR:Euro|FJD:Fijian Dollar|FKP:Falkland Islands Pound|GBP:British Pound|GEL:Georgian Lari|GHS:Ghanaian Cedi|GIP:Gibraltar Pound",
  "GMD:Gambian Dalasi|GNF:Guinean Franc|GTQ:Guatemalan Quetzal|GYD:Guyanese Dollar|HKD:Hong Kong Dollar|HNL:Honduran Lempira",
  "HRK:Croatian Kuna|HTG:Haitian Gourde|HUF:Hungarian Forint|IDR:Indonesian Rupiah|ILS:Israeli New Shekel|INR:Indian Rupee",
  "IQD:Iraqi Dinar|IRR:Iranian Rial|ISK:Icelandic Krona|JMD:Jamaican Dollar|JOD:Jordanian Dinar|JPY:Japanese Yen|KES:Kenyan Shilling",
  "KGS:Kyrgyzstani Som|KHR:Cambodian Riel|KMF:Comorian Franc|KPW:North Korean Won|KRW:South Korean Won|KWD:Kuwaiti Dinar",
  "KYD:Cayman Islands Dollar|KZT:Kazakhstani Tenge|LAK:Lao Kip|LBP:Lebanese Pound|LKR:Sri Lankan Rupee|LRD:Liberian Dollar",
  "LSL:Lesotho Loti|LYD:Libyan Dinar|MAD:Moroccan Dirham|MDL:Moldovan Leu|MGA:Malagasy Ariary|MKD:Macedonian Denar|MMK:Myanmar Kyat",
  "MNT:Mongolian Tugrik|MOP:Macanese Pataca|MRU:Mauritanian Ouguiya|MUR:Mauritian Rupee|MVR:Maldivian Rufiyaa|MWK:Malawian Kwacha",
  "MXN:Mexican Peso|MYR:Malaysian Ringgit|MZN:Mozambican Metical|NAD:Namibian Dollar|NGN:Nigerian Naira|NIO:Nicaraguan Cordoba",
  "NOK:Norwegian Krone|NPR:Nepalese Rupee|NZD:New Zealand Dollar|OMR:Omani Rial|PAB:Panamanian Balboa|PEN:Peruvian Sol",
  "PGK:Papua New Guinean Kina|PHP:Philippine Peso|PKR:Pakistani Rupee|PLN:Polish Zloty|PYG:Paraguayan Guarani|QAR:Qatari Riyal",
  "RON:Romanian Leu|RSD:Serbian Dinar|RUB:Russian Ruble|RWF:Rwandan Franc|SAR:Saudi Riyal|SBD:Solomon Islands Dollar",
  "SCR:Seychellois Rupee|SDG:Sudanese Pound|SEK:Swedish Krona|SGD:Singapore Dollar|SHP:Saint Helena Pound|SLE:Sierra Leonean Leone",
  "SLL:Sierra Leonean Leone (old)|SOS:Somali Shilling|SRD:Surinamese Dollar|SSP:South Sudanese Pound|STN:Sao Tome and Principe Dobra",
  "SVC:Salvadoran Colon|SYP:Syrian Pound|SZL:Swazi Lilangeni|THB:Thai Baht|TJS:Tajikistani Somoni|TMT:Turkmenistani Manat",
  "TND:Tunisian Dinar|TOP:Tongan Paanga|TRY:Turkish Lira|TTD:Trinidad and Tobago Dollar|TWD:New Taiwan Dollar|TZS:Tanzanian Shilling",
  "UAH:Ukrainian Hryvnia|UGX:Ugandan Shilling|USD:US Dollar|UYU:Uruguayan Peso|UZS:Uzbekistani Som|VED:Venezuelan Digital Bolivar",
  "VES:Venezuelan Bolivar|VND:Vietnamese Dong|VUV:Vanuatu Vatu|WST:Samoan Tala|XAF:Central African CFA Franc|XCD:East Caribbean Dollar",
  "XCG:Caribbean Guilder|XDR:Special Drawing Rights|XOF:West African CFA Franc|XPF:CFP Franc|XSU:Sucre|YER:Yemeni Rial",
  "ZAR:South African Rand|ZMW:Zambian Kwacha|ZWG:Zimbabwe Gold|ZWL:Zimbabwean Dollar (old)",
];
export const CURRENCIES: readonly { readonly code: string; readonly name: string }[] = Object.freeze(
  PACKED_CURRENCIES.flatMap((row) => row.split("|").map((pair) => {
    const [code, name] = pair.split(":") as [string, string];
    return Object.freeze({ code, name });
  })),
);
export const CURRENCY_CODES: readonly string[] = Object.freeze(CURRENCIES.map((c) => c.code));
const currencyCodes = new Set(CURRENCY_CODES);
const currencyNames = new Map(CURRENCIES.map((c) => [c.code, c.name]));
export const isCurrencyCode = (code: string) => currencyCodes.has(code);
export const currencyLabel = (code: string) => (currencyNames.has(code) ? `${code} · ${currencyNames.get(code)}` : code);
/** Withdrawn codes kept only so existing deals still read/move (H-1); refused for business currency (BP-4). */
export const WITHDRAWN_CURRENCY_CODES: readonly string[] = Object.freeze(["CUC", "HRK", "SLL", "ZWL"]);
const withdrawnCodes = new Set(WITHDRAWN_CURRENCY_CODES);
export const ACTIVE_CURRENCIES = Object.freeze(CURRENCIES.filter((c) => !withdrawnCodes.has(c.code)));
export const ACTIVE_CURRENCY_CODES: readonly string[] = Object.freeze(ACTIVE_CURRENCIES.map((c) => c.code));
export const isActiveCurrencyCode = (code: string) => currencyCodes.has(code) && !withdrawnCodes.has(code);
export const currencyCodeSchema = z.string().refine(isCurrencyCode, "Expected an ISO 4217 code such as USD");
export const activeCurrencyCodeSchema = z.string().refine(isActiveCurrencyCode, "Expected an active ISO 4217 code such as USD");
/** H-1 rev 4: reads accept legacy three-letter uppercase codes until corrected. */
export const storedCurrencyCodeSchema = z.string().regex(/^[A-Z]{3}$/, "Expected three capital letters");
