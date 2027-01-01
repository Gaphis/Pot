import comfyui from '../../bin/plugin/providers/comfyui/index.js';

export function comfySettings(port) {
  return {...comfyui.settings.defaults,port,models:{
    demo:{unet:'demo',clip:'demo',clipType:'stable_diffusion',vae:'demo',upscaler:'demo',
      steps:8,refineSteps:8,cfg:1,zeroNegative:true},
  }};
}
