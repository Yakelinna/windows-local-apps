import { BackingProcessor } from './backing.js';

let processor;
self.onmessage = ({ data: { left, right, rate, final } }) => {
  try {
    processor ??= new BackingProcessor(rate);
    const removed = processor.push(left, right, final);
    self.postMessage(removed, [removed.buffer]);
    if (final) processor = null;
  } catch {
    processor = null;
    self.postMessage(null);
  }
};
