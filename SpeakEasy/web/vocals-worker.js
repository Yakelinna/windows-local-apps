import {VocalProcessor} from './vocals.js';

let processor;
self.onmessage=({data:{left,right,rate,final}})=>{
  try {
    processor??=new VocalProcessor(rate);
    const output=processor.push(left,right,final);
    self.postMessage(output,[output.buffer]);
    if(final) processor=null;
  } catch {
    processor=null;
    self.postMessage(null);
  }
};
