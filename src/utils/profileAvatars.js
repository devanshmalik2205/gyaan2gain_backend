// Automatically bundles all 95 SVG characters from src/assets/Profile_Pic_SVG/ (ignoring .DS_Store)
const svgModules = import.meta.glob('../assets/Profile_Pic_SVG/*.svg', {
  eager: true,
  import: 'default',
});

// Detect which illustration pack/collection an SVG belongs to
function getCollectionName(fileName) {
  const base = fileName.replace(/\.svg$/i, '').toLowerCase();
  if (base.startsWith('afterclap')) return 'Afterclap';
  if (base.startsWith('cranks')) return 'Cranks';
  if (base.startsWith('delivery boy')) return 'Delivery Boy';
  if (base.startsWith('e-commerce')) return 'E-commerce';
  if (base.startsWith('funny bunny')) return 'Funny Bunny';
  if (base.startsWith('guacamole')) return 'Guacamole';
  if (base.startsWith('juicy')) return 'Juicy';
  if (base.startsWith('no comment')) return 'No Comments';
  if (base.startsWith('no gravity')) return 'No Gravity';
  if (base.startsWith('oslo')) return 'OSLO';
  if (base.startsWith('teamwork')) return 'Teamwork';
  if (base.startsWith('upstream')) return 'Upstream';
  return 'Originals';
}

// Format clean human-readable labels for all 95 SVG files
function formatAvatarLabel(fileName) {
  const base = fileName.replace(/\.svg$/i, '');
  if (base === '01') return 'Explorer #1';

  // Normalize "No comments 3" vs "No Comments-1" vs "Delivery boy-2"
  const match = base.match(/^(.*?)[-\s]+(\d+)$/);
  if (match) {
    const title = match[1]
      .split(' ')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    return `${title} #${match[2]}`;
  }

  return base
    .split(' ')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export const PROFILE_AVATARS = Object.entries(svgModules)
  .map(([path, url]) => {
    const fileName = path.split('/').pop();
    return {
      id: `svg:${fileName}`,
      fileName,
      collection: getCollectionName(fileName),
      label: formatAvatarLabel(fileName),
      url,
    };
  })
  .sort((a, b) =>
    a.collection.localeCompare(b.collection) ||
    a.fileName.localeCompare(b.fileName, undefined, { numeric: true, sensitivity: 'base' })
  );

export const AVATAR_COLLECTIONS = [
  'All',
  ...Array.from(new Set(PROFILE_AVATARS.map((a) => a.collection))),
];

/**
 * Resolves a stored `profile_image_url` (either `svg:Filename.svg`, an https:// URL, or null)
 * into a renderable image src.
 */
export function resolveAvatarSrc(profileImageUrl, fallbackPhotoUrl = null) {
  if (profileImageUrl && profileImageUrl.startsWith('svg:')) {
    const fileName = profileImageUrl.slice(4);
    const match = PROFILE_AVATARS.find((a) => a.fileName.toLowerCase() === fileName.toLowerCase());
    if (match) return match.url;
  }
  if (profileImageUrl) return profileImageUrl;
  if (fallbackPhotoUrl) return fallbackPhotoUrl;
  return PROFILE_AVATARS[0]?.url || null;
}