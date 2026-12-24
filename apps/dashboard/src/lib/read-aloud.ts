import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

const never = () => () => undefined;
const canSpeak = () => "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;

/** Reads text with the browser's own voice (inbox-home.md H-14). `supported` is false on the server and in a browser without one. */
export function useReadAloud() {
  const supported = useSyncExternalStore(never, canSpeak, () => false);
  const [reading, setReading] = useState(false);
  // Held here because Safari drops the events of an utterance that nothing holds.
  const current = useRef<SpeechSynthesisUtterance[] | null>(null);
  const stop = useCallback(() => {
    if (!current.current) return;
    current.current = null;
    window.speechSynthesis.cancel();
    setReading(false);
  }, []);
  /** One utterance per sentence: desktop Chrome can cut a long one short and then never say that it ended. */
  const read = useCallback((sentences: readonly string[]) => {
    const voice = window.speechSynthesis;
    const said = sentences.map((text) => Object.assign(new SpeechSynthesisUtterance(text), { lang: "en-US" })), last = said.at(-1);
    if (!last) return;
    // An event of an earlier reading can arrive late and must not end this one.
    last.onend = last.onerror = () => { if (current.current === said) { current.current = null; setReading(false); } };
    if (voice.speaking || voice.pending) voice.cancel(); // Only then: Chrome can drop what it is told right after a cancel.
    current.current = said;
    setReading(true);
    for (const sentence of said) voice.speak(sentence);
  }, []);
  useEffect(() => {
    window.addEventListener("pagehide", stop);
    return () => { window.removeEventListener("pagehide", stop); stop(); };
  }, [stop]);
  return { supported, reading, read, stop };
}
