// Only the microphone reaches this worklet. The guide track goes straight to the speakers.
class SingingCapture extends AudioWorkletProcessor {
  constructor(){
    super();this.chunk=new Float32Array(4096);this.n=0;this.done=false;
    this.port.onmessage=()=>{this.done=true;this.flush();this.port.postMessage(null);};
  }
  flush(){
    if(!this.n)return;
    const block=this.chunk.slice(0,this.n);
    this.port.postMessage(block,[block.buffer]);this.n=0;
  }
  process(inputs) {
    if(this.done)return false;
    const input=inputs[0]?.[0];
    if(input)for(let i=0;i<input.length;i++){
      this.chunk[this.n++]=input[i];
      if(this.n===this.chunk.length)this.flush();
    }
    return true;
  }
}
registerProcessor('singing-capture',SingingCapture);
