import { tryGetGuild } from '../bot/client';

/**
 * Emojis dans les textes du bot : les fenêtres de Discord ne transforment pas « :nom: » en emoji.
 * On le fait ici : emojis personnalisés du serveur d'abord, puis emojis courants.
 */
export const STANDARD_EMOJIS: Record<string, string> = {
  fire: '🔥', zap: '⚡', boom: '💥', sparkles: '✨', star: '⭐', star2: '🌟', dizzy: '💫', tada: '🎉', confetti_ball: '🎊',
  rocket: '🚀', trophy: '🏆', medal: '🏅', first_place: '🥇', crown: '👑', gem: '💎', gift: '🎁', moneybag: '💰',
  crossed_swords: '⚔️', dagger: '🗡️', shield: '🛡️', bow_and_arrow: '🏹', ninja: '🥷', martial_arts_uniform: '🥋', punch: '👊', muscle: '💪',
  ocean: '🌊', droplet: '💧', cyclone: '🌀', dash: '💨', tornado: '🌪️', rock: '🪨', mountain: '⛰️', volcano: '🌋', leaves: '🍃', snowflake: '❄️',
  warning: '⚠️', no_entry: '⛔', x: '❌', white_check_mark: '✅', check: '✅', heavy_check_mark: '✔️', question: '❓', exclamation: '❗', bangbang: '‼️',
  bell: '🔔', mega: '📣', loudspeaker: '📢', new: '🆕', up: '🆙', soon: '🔜', hourglass: '⏳', clock: '🕒', calendar: '📅', alarm_clock: '⏰',
  wrench: '🔧', hammer: '🔨', tools: '🛠️', gear: '⚙️', bug: '🐞', lock: '🔒', unlock: '🔓', key: '🔑', link: '🔗', pushpin: '📌', memo: '📝', scroll: '📜',
  video_game: '🎮', joystick: '🕹️', game_die: '🎲', dart: '🎯', test_tube: '🧪', chart: '📈', bar_chart: '📊', map: '🗺️', globe: '🌍',
  heart: '❤️', orange_heart: '🧡', yellow_heart: '💛', green_heart: '💚', blue_heart: '💙', purple_heart: '💜', black_heart: '🖤', broken_heart: '💔',
  eyes: '👀', wave: '👋', clap: '👏', pray: '🙏', thumbsup: '👍', thumbsdown: '👎', ok_hand: '👌', point_right: '👉', point_left: '👈', point_down: '👇',
  smile: '😄', joy: '😂', sweat_smile: '😅', wink: '😉', sunglasses: '😎', thinking: '🤔', fire_eyes: '😍', skull: '💀', sob: '😭', rage: '😡', partying_face: '🥳',
  arrow_right: '➡️', arrow_left: '⬅️', arrow_up: '⬆️', arrow_down: '⬇️', red_circle: '🔴', green_circle: '🟢', yellow_circle: '🟡', blue_circle: '🔵', purple_circle: '🟣',
  one: '1️⃣', two: '2️⃣', three: '3️⃣', four: '4️⃣', five: '5️⃣', hundred: '💯',
};

/** Un emoji personnalisé, prêt à écrire dans un message. */
export function customEmojiString(e: { id: string; name: string | null; animated: boolean | null }): string {
  return `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`;
}

/**
 * Remplace « :nom: » par l'emoji correspondant. Ne touche pas aux emojis déjà formatés (<:nom:id>),
 * ni aux heures (12:30:45) : le nom doit contenir au moins une lettre.
 */
export function replaceEmojis(text: string, custom?: Map<string, string>): string {
  if (!text || !text.includes(':')) return text;
  const map = custom ?? serverEmojiMap();
  return text.replace(/(?<![<\w]):([A-Za-z0-9_~-]{2,32}):(?!\d+>)/g, (whole, raw: string) => {
    if (!/[A-Za-z]/.test(raw)) return whole;
    const name = raw.toLowerCase();
    return map.get(name) ?? STANDARD_EMOJIS[name] ?? whole;
  });
}

/** Emojis personnalisés du serveur (nom en minuscules → <:nom:id>). */
export function serverEmojiMap(): Map<string, string> {
  const map = new Map<string, string>();
  const guild = tryGetGuild();
  if (!guild) return map;
  for (const e of guild.emojis.cache.values()) if (e.name && e.available !== false) map.set(e.name.toLowerCase(), customEmojiString(e));
  return map;
}
