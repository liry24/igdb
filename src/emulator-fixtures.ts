import type { Cover, Endpoint, EndpointMap, Game, Platform } from './index.js'

export type EmulatorDataset = Partial<{
    [E in Endpoint]: readonly EndpointMap[E][]
}>

const builtInCovers: readonly Cover[] = [
    { id: 1001, game: 126459, image_id: 'co2mvt', width: 600, height: 800 },
    { id: 1002, game: 114795, image_id: 'co1wzo', width: 600, height: 800 },
    { id: 1003, game: 191692, image_id: 'co5vmg', width: 600, height: 800 },
    { id: 1004, game: 115, image_id: 'co49wj', width: 600, height: 800 },
    { id: 1005, game: 125174, image_id: 'co530b', width: 600, height: 800 },
    { id: 1006, game: 242408, image_id: 'co670h', width: 600, height: 800 },
    { id: 1007, game: 119133, image_id: 'co4jni', width: 600, height: 800 },
    { id: 1008, game: 279661, image_id: 'co904o', width: 600, height: 800 },
    { id: 1009, game: 143613, image_id: 'co4s11', width: 600, height: 800 },
    { id: 1010, game: 121, image_id: 'co8fu7', width: 600, height: 800 },
    { id: 1011, game: 386, image_id: 'co670k', width: 600, height: 800 },
    { id: 1012, game: 115289, image_id: 'co3p2d', width: 600, height: 800 },
    { id: 1013, game: 217590, image_id: 'co7lbb', width: 600, height: 800 },
]

const builtInPlatforms: readonly Platform[] = [
    { id: 6, slug: 'win', name: 'PC (Microsoft Windows)', abbreviation: 'PC' },
    { id: 48, slug: 'ps4--1', name: 'PlayStation 4', abbreviation: 'PS4' },
    { id: 130, slug: 'switch', name: 'Nintendo Switch', abbreviation: 'Switch' },
    { id: 167, slug: 'ps5', name: 'PlayStation 5', abbreviation: 'PS5' },
    { id: 169, slug: 'series-x-s', name: 'Xbox Series X|S', abbreviation: 'Series X|S' },
]

const builtInGames: readonly Game[] = [
    { id: 126459, slug: 'valorant', name: 'VALORANT', cover: 1001, platforms: [6, 167, 169], rating: 78 },
    {
        id: 114795,
        slug: 'apex-legends',
        name: 'Apex Legends',
        cover: 1002,
        platforms: [6, 48, 130, 167, 169],
        rating: 81,
    },
    {
        id: 191692,
        slug: 'street-fighter-6',
        name: 'Street Fighter 6',
        cover: 1003,
        platforms: [6, 48, 167, 169],
        rating: 89,
    },
    { id: 115, slug: 'league-of-legends', name: 'League of Legends', cover: 1004, platforms: [6], rating: 80 },
    {
        id: 125174,
        slug: 'overwatch-2',
        name: 'Overwatch 2',
        cover: 1005,
        platforms: [6, 48, 130, 167, 169],
        rating: 72,
    },
    { id: 242408, slug: 'counter-strike-2', name: 'Counter-Strike 2', cover: 1006, platforms: [6], rating: 82 },
    { id: 119133, slug: 'elden-ring', name: 'Elden Ring', cover: 1007, platforms: [6, 48, 167, 169], rating: 95 },
    {
        id: 279661,
        slug: 'monster-hunter-wilds',
        name: 'Monster Hunter Wilds',
        cover: 1008,
        platforms: [6, 167, 169],
        rating: 87,
    },
    { id: 143613, slug: 'splatoon-3', name: 'Splatoon 3', cover: 1009, platforms: [130], rating: 84 },
    { id: 121, slug: 'minecraft', name: 'Minecraft', cover: 1010, platforms: [6, 48, 130, 167, 169], rating: 91 },
    { id: 27789, slug: 'vrchat', name: 'VRChat', platforms: [6], rating: 76 },
    {
        id: 386,
        slug: 'final-fantasy-xiv-online',
        name: 'Final Fantasy XIV Online',
        cover: 1011,
        platforms: [6, 48, 167, 169],
        rating: 88,
    },
    {
        id: 115289,
        slug: 'hollow-knight-silksong',
        name: 'Hollow Knight: Silksong',
        cover: 1012,
        platforms: [6, 130, 167, 169],
        rating: 92,
    },
    { id: 217590, slug: 'tekken-8', name: 'Tekken 8', cover: 1013, platforms: [6, 167, 169], rating: 88 },
    { id: 228530, slug: 'hades-ii', name: 'Hades II', platforms: [6], rating: 93 },
]

export const rawEmulatorDataset: EmulatorDataset = {
    games: builtInGames,
    covers: builtInCovers,
    platforms: builtInPlatforms,
}

export const rawEmulatorAliases: Readonly<Record<number, readonly string[]>> = {
    126459: ['val'],
    114795: ['apex'],
    191692: ['sf6'],
    115: ['lol'],
    125174: ['ow2'],
    242408: ['cs2'],
    119133: [],
    279661: ['mhw', 'mh wilds'],
    143613: ['spla3'],
    121: ['mc'],
    27789: ['vrc'],
    386: ['ff14', 'ffxiv'],
    115289: ['silksong'],
    217590: [],
    228530: ['hades 2'],
}
