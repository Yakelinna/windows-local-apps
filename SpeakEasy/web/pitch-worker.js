import { analyzePitch, comparePitch } from './pitch.js';

self.onmessage = async ({ data: { operation, args } }) => {
  const onProgress = progress => self.postMessage({ progress });
  try {
    const result = operation === 'estimate'
      ? await analyzePitch(args[0], args[1], { mixed: args[2], onProgress })
      : await comparePitch(args[0], args[1], { ...args[2], onProgress });
    const buffers = Object.values(result).filter(ArrayBuffer.isView).map(view => view.buffer);
    self.postMessage({ result }, buffers);
  } catch (error) {
    self.postMessage({ error: error.message || '本机音高分析未完成。' });
  }
};
