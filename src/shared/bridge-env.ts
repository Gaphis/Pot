const inherited=new Set(['PATH','Path','SystemRoot','ComSpec','PATHEXT','TEMP','TMP','TMPDIR','LANG','LC_ALL','TZ']);

// Each bridge receives only the process basics and its own declared keys.
export function bridgeEnvironment(env:NodeJS.ProcessEnv, extra:readonly string[]=[]) {
  const environment:NodeJS.ProcessEnv={};
  for (const name of new Set([...inherited,...extra])) {
    if (name!=='ONEBOT_ACCESS_TOKEN' && env[name]!==undefined) environment[name]=env[name];
  }
  return environment;
}
