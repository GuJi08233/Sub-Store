import { tryNodeBuiltin } from './platform';

export default function getAsyncHooks() {
    return tryNodeBuiltin(() => require('async_hooks'));
}
