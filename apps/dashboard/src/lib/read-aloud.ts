import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

const never = () => () => undefined;
const canSpeak = () => "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;

/** Reads text with the browser's own voice (inbox-home.md H-13). `supported` is false on the server and in a browser without one. */
export function useReadAloud() {
  const supported = useSyncExternalStore(never, canSpeak, () => false);
  const [reading, setReading] = useState(false);
  // Safari drops the events of an utterance that nothing holds.
  const current = useRef<SpeechSynthesisUtterance | null>(null);
  const stop = useCallback(() => {
    if (!current.current) return;
    current.current = null;
    window.speechSynthesis.cancel();
    setReading(false);
  }, []);
  const read = useCallback((text: string) => {
    const said = new SpeechSynthesisUtterance(text);
    const done = () => { if (current.current === said) { current.current = null; setReading(false); } };
    said.lang = "en-US"; said.onend = done; said.onerror = done;
    window.speechSynthesis.cancel();
    current.current = said;
    setReading(true);
    window.speechSynthesis.speak(said);
  }, []);
  useEffect(() => stop, [stop]);
  return { supported, reading, read, stop };
}
