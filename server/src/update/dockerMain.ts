import { coordinateDockerUpdate, recoverDockerStartup, type DockerUpdateJob } from './docker';

if (import.meta.main) {
  if (process.argv[2] === 'recover') await recoverDockerStartup(process.env.ABU_DATA_DIR ?? '/var/lib/abu');
  else if (process.argv[2] === 'supervise') await coordinateDockerUpdate(JSON.parse(process.argv[3]) as DockerUpdateJob);
  else throw new Error('Unknown Docker update operation');
}
