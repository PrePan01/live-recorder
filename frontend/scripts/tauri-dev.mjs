import tauri from '@tauri-apps/cli';
import { prepareDevTrashHelper } from '../../scripts/dev-trash-helper.mjs';

prepareDevTrashHelper({ required: true });
await tauri.run(['dev', ...process.argv.slice(2)], 'npm run tauri:dev');
