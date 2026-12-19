// OS-25: block real Google calls in tests; allow loopback fakes.
const real = globalThis.fetch.bind(globalThis), BLOCKED = ["google.com", "googleapis.com"];
const hostOf = (i: Parameters<typeof fetch>[0]) => {
  try { return new URL(typeof i === "string" ? i : i instanceof URL ? i.href : i.url).hostname.toLowerCase(); }
  catch { return ""; }
};
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const h = hostOf(input);
  if (BLOCKED.some((d) => h === d || h.endsWith(`.${d}`))) throw new Error("real_google_call_in_test");
  return real(input, init);
}) as typeof fetch;
