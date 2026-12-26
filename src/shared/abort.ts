// Cancellation must release the host even if an extension ignores its signal.
// Observe late rejections, discard late results and never replay side effects.
export function untilAborted<T>(signal:AbortSignal, start:()=>T|Promise<T>):Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve,reject)=>{
    const stop=()=>reject(signal.reason);
    signal.addEventListener('abort',stop,{once:true});
    try {
      Promise.resolve(start()).then(resolve,reject).finally(()=>signal.removeEventListener('abort',stop));
    } catch (error) {
      signal.removeEventListener('abort',stop);
      reject(error);
    }
  });
}
