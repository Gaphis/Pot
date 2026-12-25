export interface Fact {
  ref:string; kind:string; topic:string; text:string;
  evidence:{ source:string; at:number }[];
}
