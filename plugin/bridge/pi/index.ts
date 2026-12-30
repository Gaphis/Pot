import { piKeys } from './environment.js';
import type { BridgePlugin } from '../../../shared/bridge-contract.js';
import { PiProvider } from './provider.js';

export default {
  id:'pi',label:'Pi',
  environment:piKeys,
  create:({imageCache,environment})=>new PiProvider('pi',imageCache,false,undefined,environment),
} satisfies BridgePlugin;
