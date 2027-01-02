import { readFileSync } from 'fs';
import { isReadonlyCopy } from './backendMode';

// In readonly_copy mode no real account may be read from the image:
// DB_JSON is never read and the user database is empty.
let rawData: any = [];
if (!isReadonlyCopy()) {
    try {
        rawData = JSON.parse(readFileSync(`${process.env.DB_JSON}`,'utf8'));
    } catch(e) {
        // eslint-disable-next-line no-console
        console.log('Failed loading userDB',e);
    }
}
export const userDB = Object.keys(rawData).length ? rawData : {};
