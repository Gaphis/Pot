import type { ServicePlugin } from '../../../harness/service-plugin.js';
import { activityText } from '../../../shared/group-activity.js';

export default {
  id:'group-activity',
  capabilities:{group_activity:{default:true,run(id,activity){
    return '#'+id+' '+activityText(activity);
  }}},
} satisfies ServicePlugin;
