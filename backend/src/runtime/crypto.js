import { tryNodeBuiltin } from './platform';

export default function getCrypto() {
    return tryNodeBuiltin(() => require('crypto'));
}
