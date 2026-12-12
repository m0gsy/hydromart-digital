export type Step = { t: string; say: string; icon: string; tts?: string }; // tts = spelling for the voice (abbreviations, numbers); say = subtitle
export type Script = {
  no: string;
  judul: string;
  hook: string; // spoken on the intro scene
  hookTts?: string;
  steps: Step[];
  warn?: Step; // optional "jangan sampai" scene before the outro
  outro: { t: string; say: string; items: string[]; tts?: string };
};
/** seconds of recorded narration per scene key (intro, s1.., warn, outro); absent = no audio yet */
export type Timings = Record<string, number>;
