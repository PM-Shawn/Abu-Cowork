import config from '../vitest.config';
import { createChromiumDetector, defaultTestFiles } from './chromiumProjects';

const { include, exclude, projects } = config.test;
const files = defaultTestFiles(include, exclude);
const chromium = new Set(projects[1].test.include);
const launchesChromium = createChromiumDetector();
const misplaced = files.filter(file => launchesChromium(file) !== chromium.has(file));

if (misplaced.length) {
  console.error('Update chromiumTests in vitest.config.ts:');
  for (const file of misplaced) console.error(`  ${chromium.has(file) ? 'Remove' : 'Add'} ${file}`);
  process.exitCode = 1;
} else {
  console.log(`Checked ${files.length} default test files (${chromium.size} Chromium).`);
}
