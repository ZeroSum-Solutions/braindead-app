// OS-25: block real Google calls in tests; allow loopback fake servers.
const real = globalThis.fetch.bind(globalThis);
const BLOCKED = ["google.com", "googleapis.com"];
const hostOf = (input: Parameters<typeof fetch>[0]) => {
  try { return new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).hostname.toLowerCase(); }
  catch { return ""; }
};
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const host = hostOf(input);
  if (BLOCKED.some((d) => host === d || host.endsWith(`.${d}`))) throw new Error("real_google_call_in_test");
  return real(input, init);
}) as typeof fetch;
