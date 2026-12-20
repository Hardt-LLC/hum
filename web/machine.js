import {boot, step} from './process.js';
import {decodeFrame, encodeEvent} from './wire.mjs';

function stop(error) {
  postMessage({error: error.message});
  close();
}

boot().then(() => {
  postMessage({ready: true});
  const frame = decodeFrame(step());
  if (frame.status !== 'ok' || frame.revision !== '0') throw new Error('Invalid initial frame.');
  postMessage(frame);
  self.onmessage = ({data}) => {
    try {
      const line = encodeEvent(data);
      // Validation precedes stdin: a rejected field leaves the model untouched.
      postMessage(line === null ? {status: 'invalid'} : decodeFrame(step(line)));
    } catch (error) { stop(error); }
  };
}).catch(stop);
