import { parseArgs } from 'node:util';
import { z } from 'zod';

export const { values } = parseArgs({ options: {
  port: { type: 'string', default: '8787' },
  profile: { type: 'string', default: 'deepseek' },
  'onebot-send': { type: 'boolean', default: false },
  'qq-images': { type: 'boolean', default: false },
  'qq-search': { type:'boolean', default:false },
  'qq-private-send': { type: 'boolean', default: false },
  'enable-deepseek': { type: 'boolean', default: false },
  'enable-openai': { type: 'boolean', default: false },
  pi: { type:'boolean', default:false },
  settings: { type: 'string' },
} });
export const port = z.coerce.number().int().min(0).max(65535).parse(values.port);

if (values['qq-private-send'] && values['onebot-send']) throw new Error('Choose a single send mode.');
if (values.pi && (values['enable-deepseek'] || values['enable-openai'])) throw new Error('Choose --pi or explicit providers.');
if (!values.pi && !values['enable-deepseek'] && (values['qq-images'] || values['qq-search']))
  throw new Error('--qq-images and --qq-search require --enable-deepseek or --pi.');
