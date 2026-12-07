import { tryNodeBuiltin } from './platform';

export default function getDns() {
    return tryNodeBuiltin(() => require('dns'));
}
