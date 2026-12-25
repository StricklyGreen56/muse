import {createHash} from 'node:crypto';
import {cleanArtistName, cleanTitle} from './lyrics.js';

type Named = {title: string; artist: string};

// "Song (Remix)" is a different song; "Song (Official Video)" or "Song - 2016 Remaster" isn't.
const OTHER_VERSION = /\b(?:remix|mix|live|slowed|sped|nightcore|cover|acoustic|instrumental|mashup|pt|part|vol|version)\b/i;
const SAME_SONG_NOTE = /\b(?:remaster(?:ed)?|mono|stereo|single version|album version|explicit|deluxe|bonus track)\b/i;

const simplify = (text: string) => text.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
  .replace(/[([{][^)\]}]*[)\]}]/g, part => (OTHER_VERSION.test(part) && !SAME_SONG_NOTE.test(part) ? part : ' '))
  .replace(/\s(?:feat|ft|featuring)\b.*$/, ' ')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Splits "Artist - Song" uploads into who and what. */
const nameParts = ({title, artist}: Named): Named => {
  const track = cleanTitle(title) || title;
  const by = cleanArtistName(artist ?? '');
  const dash = /^(.+?)\s+[-–—]\s+(.+)$/.exec(track);
  if (!dash) {
    return {title: track, artist: by};
  }

  if (SAME_SONG_NOTE.test(dash[2]) || simplify(dash[2]) === simplify(by)) {
    return {title: dash[1], artist: by};
  }

  // "Take On Me - Live" is still by the uploader
  return simplify(dash[1]) !== simplify(by) && OTHER_VERSION.test(dash[2]) && dash[2].split(' ').length <= 2
    ? {title: track, artist: by}
    : {title: dash[2], artist: dash[1]};
};

/** The main artist, so "A", "A & B" and "A - Topic" count as the same one. */
export const artistKey = (song: Named): string => simplify(nameParts(song).artist.split(/,|&|\sx\s|\sfeat\b|\sft\b/i)[0]);

/** The same text for every upload of a song. */
export const songIdentity = (song: Named): string => {
  const {title} = nameParts(song);
  // A title that's only symbols still needs a key of its own.
  return `${artistKey(song)}|${simplify(title) || title.toLowerCase().trim()}`;
};

/** Short enough for a button ID. */
export const songHash = (song: Named): string => createHash('sha1').update(songIdentity(song)).digest('hex').slice(0, 12);
