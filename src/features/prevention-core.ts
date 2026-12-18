export const contextualRules = ["hostility","retaliation","sexual","age-related","discrimination","evasion"] as const;
export type ContextRule = typeof contextualRules[number];
export type RuleMode = "disabled" | "shadow" | "flag" | "enforce";
export type ContextMessage = {authorId:string; content:string; at:number};
export function normalizeText(text:string):string {
  return text.normalize("NFKC").toLowerCase().replace(/[\u200b-\u200f\u2060\ufeff]/g,"").replace(/\s+/g," ").trim();
}
export function detectContext(text:string, context:ContextMessage[], authorId:string):ContextRule[] {
  const t=normalizeText(text);
  const previous=context.slice(-8).map(m=>normalizeText(m.content)).join(" ");
  const own=context.filter(m=>m.authorId===authorId).slice(-3).map(m=>normalizeText(m.content)).join(" ");
  const rules:ContextRule[]=[];
  if (/\b(?:fuck off|go fuck yourself|shut the fuck up|kill yourself|you(?:'re| are) (?:a )?(?:idiot|loser|moron|worthless))\b/.test(t)) rules.push("hostility");
  if (/\b(?:snitch|rat|reporter)\b/.test(t) && /\b(?:fuck|shut|hate|loser|idiot|stupid|bitch|shitter|ban|cry)\w*\b/.test(t+" "+previous)) rules.push("retaliation");
  if (/\b(?:send (?:me )?nudes|wanna (?:fuck|smash)|(?:kiss|smash) me|daddy kink|sexual roleplay|sit on my face)\b/.test(t) || (/\b(?:keep it (?:our|a) (?:little |lil )?secret|don't tell anyone)\b/.test(t)&&/\b(?:kiss|touch|date|dm|jail|minor|underage)\b/.test(previous))) rules.push("sexual");
  if (/\b(?:underage|minor|under \d{1,2}|\d{1,2}\s*(?:yo|years? old)|jail)\b/.test(t+" "+own+" "+previous) && /\b(?:kiss|date|smash|nudes|secret|dm me|text me)\b/.test(t) && /\b(?:underage|minor|under \d{1,2}|\d{1,2}\s*(?:yo|years? old)|jail|secret)\b/.test(t+" "+own+" "+previous)) rules.push("age-related");
  if (/\b(?:gay|trans|women|girls|men|boys|black people|disabled people)\b/.test(t) && /\b(?:all|are|because|should)\b/.test(t) && /\b(?:weak|inferior|disgusting|worthless|hate|subhuman)\b/.test(t)) rules.push("discrimination");
  return [...new Set(rules)];
}
export function suggestedSlowmode(count:number, thresholds:number[]=[30,60,100,150]):number {
  return count>thresholds[3]! ? 30 : count>thresholds[2]! ? 15 : count>thresholds[1]! ? 10 : count>thresholds[0]! ? 5 : 0;
}
export const activeAt=(issued:number,expiry:number,now:number)=>issued<=now&&now<expiry;
export function messageLinkValid(link:string,guildId:string):boolean {
  return new RegExp("^https://(?:www\\.|canary\\.|ptb\\.)?discord(?:app)?\\.com/channels/"+guildId+"/\\d{17,20}/\\d{17,20}$").test(link);
}

export function detectEvasion(text:string,terms:string[]):boolean{
 const raw=text.toLowerCase();
 const normalized=normalizeText(text);
 const compact=normalized.replace(/(?<=\p{L})[._*|\-]+(?=\p{L})/gu,"");
 return terms.some(term=>{const t=normalizeText(term);return t.length>=4&&!raw.includes(t)&&(normalized.includes(t)||(!t.includes(" ")&&compact.split(/\s+/).some(w=>w.includes(t))));});
}
