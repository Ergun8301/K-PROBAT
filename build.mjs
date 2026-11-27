#!/usr/bin/env node
// ============================================================================
//  build.mjs — génère le site publié (site/) à partir des sources (src/).
// ----------------------------------------------------------------------------
//  Les DEUX seules valeurs propres au site sont dans site.config.json :
//    siteUrl : adresse publique du site, sans / final  (ex. "https://k-probat.fr")
//    client  : identifiant du client (nom du projet chez IPPYX)
//  Option (vide par défaut = module désactivé) :
//    ga4Id   : identifiant Google Analytics 4 (« G-XXXXXXXXXX ») → active le
//              module IPPYX « GA4 + bandeau cookies » (src/modules/cookies-ga4/)
//
//  Ce que le build produit dans site/ :
//    - les pages HTML de src/, avec les jetons remplacés :
//        {{SITE_URL}}     adresse du site (canonical, Open Graph, JSON-LD…)
//        {{SIGNATURE}}    liens légaux + signature IPPYX (src/partials/signature.html)
//        {{JSONLD}}       fiche LocalBusiness  (src/partials/jsonld-localbusiness.html)
//        {{BREADCRUMB}}   fil d'Ariane JSON-LD (src/partials/jsonld-breadcrumb.html)
//    - sitemap.xml, généré à partir de la liste réelle des pages ;
//    - robots.txt, llms.txt et _headers, copiés depuis src/ avec {{SITE_URL}} ;
//    - assets/ copié tel quel.
//
//  Le build ÉCHOUE (et donc le déploiement) si :
//    - une adresse du site ou un lien de signature traîne en dur dans src/ ;
//    - un {{JETON}} reste non résolu ;
//    - un bloc JSON-LD n'est pas du JSON valide, ou manque sur une page ;
//    - le résultat contient une URL absolue étrangère à siteUrl.
//
//  Usage : node build.mjs   (le workflow GitHub l'exécute avant wrangler)
// ============================================================================
import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, readdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const SRC = join(ROOT, 'src'), OUT = join(ROOT, 'site');
const errors = [];
const fail = () => { if (errors.length) { console.error('✗ build annulé :\n - ' + errors.join('\n - ')); process.exit(1); } };

// Nom affiché dans le fil d'Ariane JSON-LD des pages internes (l'Accueil,
// one-page, n'en a pas). Une nouvelle page interne doit être ajoutée ici ET
// contenir le jeton {{BREADCRUMB}}.
const PAGE_NAMES = {
  'mentions-legales.html': 'Mentions légales', 'confidentialite.html': 'Politique de confidentialité',
  'maconnerie-beton-cellulaire-siporex-ytong.html': 'Béton cellulaire, Siporex & Ytong',
};
const pagePath = f => (f === 'index.html' ? '/' : '/' + f.replace(/\.html$/, ''));
const TEXT_FILES = ['robots.txt', 'llms.txt', '_headers', 'manifest.webmanifest', 'sw.js'];

// Pages locales (référencement) : une page par commune de src/villes.json,
// assemblée à partir du gabarit src/partials/ville.html. Elles ne figurent pas
// dans la navigation de l'accueil ; seul un bloc discret en pied de page leur
// donne le lien entrant nécessaire à leur exploration par les moteurs.
const VILLES = JSON.parse(readFileSync(join(SRC, 'villes.json'), 'utf8')).villes;
// Contenu modifiable depuis /admin (photos et légendes de la page pilier).
const CONTENU = JSON.parse(readFileSync(join(SRC, 'contenu.json'), 'utf8'));
const villeFile = v => `maconnerie-${v.slug}.html`;

// ---- 1. configuration -------------------------------------------------------
const cfg = JSON.parse(readFileSync(join(ROOT, 'site.config.json'), 'utf8'));
if (!/^https:\/\/[a-z0-9.-]+$/i.test(cfg.siteUrl || ''))
  errors.push(`site.config.json → "siteUrl" doit être une adresse https sans chemin ni / final (ex. "https://k-probat.fr") — reçu : ${JSON.stringify(cfg.siteUrl)}`);
if (!/^[a-z0-9-]+$/.test(cfg.client || ''))
  errors.push(`site.config.json → "client" doit être en minuscules, chiffres et tirets (ex. "k-probat") — reçu : ${JSON.stringify(cfg.client)}`);
const GA4_ID = (cfg.ga4Id || '').trim();
if (GA4_ID && !/^G-[A-Z0-9]{4,20}$/.test(GA4_ID))
  errors.push(`site.config.json → "ga4Id" doit être vide ou un identifiant GA4 (ex. "G-ABC123XYZ9") — reçu : ${JSON.stringify(cfg.ga4Id)}`);
fail();
const SITE_URL = cfg.siteUrl, SITE_HOST = new URL(SITE_URL).host;
const hostOf = u => { try { return new URL(u).host; } catch { return ''; } };
const URL_RE = /https?:\/\/[^\s"'<>)]+/g;
const foreign = h => /\.(workers|pages)\.dev$/i.test(h) && h !== SITE_HOST;

// ---- 2. contrôle : rien en dur dans les sources ----------------------------
// admin.html est l'interface d'administration : ce n'est pas une page du site
// public. Elle n'a ni canonical, ni JSON-LD, ni signature — elle est donc
// exclue des contrôles et copiée telle quelle, en noindex.
const ADMIN = 'admin.html';
const pages = readdirSync(SRC).filter(f => f.endsWith('.html') && f !== ADMIN).sort();
const partials = readdirSync(join(SRC, 'partials')).filter(f => f.endsWith('.html'));
const sources = [...pages.map(p => join('src', p)), ...partials.map(p => join('src', 'partials', p)), ...TEXT_FILES.filter(f => existsSync(join(SRC, f))).map(f => join('src', f)), join('src', 'villes.json')];
for (const f of sources) {
  for (const [u] of readFileSync(join(ROOT, f), 'utf8').matchAll(URL_RE)) {
    const h = hostOf(u);
    if (/\.(workers|pages)\.dev$/i.test(h) || h === SITE_HOST) errors.push(`${f} : adresse du site en dur « ${u} » → utiliser {{SITE_URL}}`);
    if (h === 'ippyx.com' && /utm_source=/.test(u)) errors.push(`${f} : ancien lien de signature IPPYX (avec utm) « ${u} » → signature unique : src/partials/signature-ippyx-fond-sombre.html`);
  }
}
fail();

// ---- 3. génération -----------------------------------------------------------
rmSync(OUT, { recursive: true, force: true }); mkdirSync(OUT, { recursive: true });
const partial = n => readFileSync(join(SRC, 'partials', n), 'utf8').trim();
const signature = partial('signature.html');
// Signature IPPYX (version unique du 5 nov. 2026) : copie EXACTE du fichier
// de référence, sans aucune modification (consigne SIGNATURE-IPPYX.md).
const SIG_REF = readFileSync(join(SRC, 'partials', 'signature-ippyx-fond-sombre.html'), 'utf8');
if (!signature.includes(SIG_REF.trim())) errors.push('src/partials/signature.html : la signature IPPYX doit être la copie exacte de src/partials/signature-ippyx-fond-sombre.html');
if (/ippyx-sig\b/.test(signature)) errors.push('src/partials/signature.html : ancienne signature IPPYX (ippyx-sig) encore présente');
const jsonld = partial('jsonld-localbusiness.html');
const crumbTpl = partial('jsonld-breadcrumb.html');
const jsonText = s => JSON.stringify(s).slice(1, -1);

// Module IPPYX « GA4 + bandeau cookies » (src/modules/cookies-ga4/).
// ga4Id vide → rien : ni bandeau, ni script, ni lien « Gérer les cookies »,
// et la politique de confidentialité garde son texte « sans mesure d'audience ».
// ga4Id renseigné → Consent Mode v2 tout « denied » en tête de <head>,
// CookieConsent v3 servi depuis le site, gtag.js chargé après acceptation
// seulement, lien « Gérer les cookies » à côté des liens légaux.
const COOKIES_HEAD = `<!-- Module IPPYX « GA4 + bandeau cookies » : actif car "ga4Id" est renseigné dans site.config.json -->
<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('consent','default',{ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied',analytics_storage:'denied',functionality_storage:'denied',personalization_storage:'denied',security_storage:'denied'});</script>
<link rel="stylesheet" href="assets/cookies/cookieconsent.css">
<link rel="stylesheet" href="assets/cookies/cookies-k-probat.css">
<script defer src="assets/cookies/cookieconsent.umd.js"></script>
<script defer src="assets/cookies/cookies-ga4.js" data-ga4="${GA4_ID}"></script>
`;
const LIEN_CONFIDENTIALITE = '<a href="confidentialite.html">Confidentialité</a><span class="ippyx-sep" aria-hidden="true">·</span>';
const avecCookies = html => {
  // Politique de confidentialité : garde le bloc qui correspond à l'état du module.
  html = html.replace(GA4_ID ? /[ \t]*<!-- sans-ga4 -->[\s\S]*?<!-- \/sans-ga4 -->\n?/g : /[ \t]*<!-- avec-ga4 -->[\s\S]*?<!-- \/avec-ga4 -->\n?/g, '')
    .replace(/[ \t]*<!-- \/?(?:sans|avec)-ga4 -->\n?/g, '');
  if (!GA4_ID) return html;
  return html.replace('</head>', COOKIES_HEAD + '</head>')
    .replace(LIEN_CONFIDENTIALITE, LIEN_CONFIDENTIALITE + '<a href="#" data-cc="show-preferencesModal" aria-haspopup="dialog">Gérer les cookies</a><span class="ippyx-sep" aria-hidden="true">·</span>');
};
if (!signature.includes(LIEN_CONFIDENTIALITE)) errors.push('src/partials/signature.html : lien « Confidentialité » introuvable (le lien « Gérer les cookies » s\'insère juste après)');

// Liens internes en adresses propres. Les sources écrivent « page.html » ;
// le site, lui, sert « /page » (Cloudflare redirige les .html en 308). Pour que
// Google et les visiteurs ne passent jamais par une redirection, chaque lien
// interne est réécrit : « index.html » → « / », « x.html#ancre » → « /x#ancre ».
// Appliqué APRÈS avecCookies (qui repère le lien Confidentialité tel quel).
const liensPropres = html => html.replace(/href="([a-z0-9-]+)\.html(#[^"]*)?"/gi,
  (_, nom, ancre = '') => `href="${nom === 'index' ? '/' : '/' + nom}${ancre}"`);

// Assemble une page : jetons communs (signature, JSON-LD, fil d'Ariane,
// adresse du site) + en-tête « fichier généré ». `nom` sert au fil d'Ariane et
// aux messages d'erreur ; `chemin` est l'URL propre de la page.
function assemble(source, brut, nom, chemin) {
  let html = brut
    .replace(/\{\{PHOTO([123])_(SRC|ALT|LEG)\}\}/g, (_, n, champ) => {
      const ph = CONTENU.pagePilier['photo' + n] || {};
      const v = { SRC: ph.img, ALT: ph.alt, LEG: ph.legende }[champ];
      if (!v) { errors.push(`${source} : contenu.json → pagePilier.photo${n}.${champ.toLowerCase()} manquant`); return ''; }
      return champ === 'SRC' ? v : v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    })
    .replace(/\{\{ZONE_VILLES\}\}/g, () => VILLES.map(v => `<a href="${villeFile(v)}">${v.nom}</a>`).join('\n    '))
    .replace(/\{\{ZONES\}\}/g, () => 'ZONE D\'INTERVENTION — ' + VILLES.map(v => `<a href="${villeFile(v)}" style="color:inherit;text-decoration:none">${v.nom.toUpperCase()}</a>`).join(' · '))
    .replace(/\{\{SIGNATURE\}\}/g, () => signature)
    .replace(/\{\{JSONLD\}\}/g, () => jsonld)
    .replace(/\{\{BREADCRUMB\}\}/g, () => {
      if (!nom) { errors.push(`${source} : jeton {{BREADCRUMB}} mais page sans nom de fil d'Ariane (PAGE_NAMES dans build.mjs)`); return ''; }
      return crumbTpl.replace(/\{\{PAGE_NAME\}\}/g, jsonText(nom)).replace(/\{\{PAGE_PATH\}\}/g, chemin);
    })
    // Après l'injection des partials : le JSON-LD contient lui aussi l'image
    // de partage, il faut donc la résoudre une fois le partial en place.
    .replace(/\{\{PARTAGE_IMG\}\}/g, () => CONTENU.partage.img)
    .replace(/\{\{PARTAGE_ALT\}\}/g, () => CONTENU.partage.alt.replace(/&/g, '&amp;').replace(/"/g, '&quot;'))
    .replace(/\{\{SITE_URL\}\}/g, SITE_URL);
  html = liensPropres(avecCookies(html));
  const left = [...new Set([...html.matchAll(/\{\{[A-Z_]+\}\}/g)].map(m => m[0]))];
  if (left.length) errors.push(`${source} : jeton(s) non résolu(s) : ${left.join(', ')}`);
  return html.replace(/^<!DOCTYPE html>\s*/i, `<!DOCTYPE html>\n<!-- Fichier GÉNÉRÉ par build.mjs à partir de ${source} — ne pas modifier ici : modifiez la source, puis relancez node build.mjs -->\n`);
}

for (const p of pages) {
  writeFileSync(join(OUT, p), assemble(`src/${p}`, readFileSync(join(SRC, p), 'utf8'), PAGE_NAMES[p], pagePath(p)));
}
fail();

// ---- 3 bis. pages locales (une par commune) --------------------------------
// Le gabarit est commun ; le CONTENU de chaque commune vient de villes.json et
// doit rester réellement différent d'une page à l'autre (sinon Google les
// traite en « pages satellites »). Chaque page renvoie vers les autres.
const villeTpl = partial('ville.html');
const lienVille = v => `<a href="${villeFile(v)}">${v.nom}</a>`;
const villePages = [];
for (const v of VILLES) {
  const f = villeFile(v);
  const brut = villeTpl
    .replace(/\{\{VILLE\}\}/g, v.nom).replace(/\{\{CP\}\}/g, v.cp).replace(/\{\{SLUG\}\}/g, v.slug)
    .replace(/\{\{DISTANCE\}\}/g, v.distance).replace(/\{\{INTRO\}\}/g, v.intro)
    .replace(/\{\{CONTEXTE\}\}/g, v.contexte).replace(/\{\{CHANTIER\}\}/g, v.chantier)
    .replace(/\{\{QUESTION_JSON\}\}/g, jsonText(v.question)).replace(/\{\{REPONSE_JSON\}\}/g, jsonText(v.reponse))
    .replace(/\{\{QUESTION\}\}/g, v.question).replace(/\{\{REPONSE\}\}/g, v.reponse)
    .replace(/\{\{LIENS_VILLES\}\}/g, VILLES.filter(o => o.slug !== v.slug).map(lienVille).join('\n    '));
  writeFileSync(join(OUT, f), assemble('src/partials/ville.html', brut, `Maçon à ${v.nom}`, pagePath(f)));
  villePages.push(f);
}
fail();
const allPages = [...pages, ...villePages];

cpSync(join(SRC, 'assets'), join(OUT, 'assets'), { recursive: true });
if (GA4_ID) cpSync(join(SRC, 'modules', 'cookies-ga4'), join(OUT, 'assets', 'cookies'), { recursive: true });
if (GA4_ID) { const js = join(OUT, 'assets', 'cookies', 'cookies-ga4.js'); writeFileSync(js, liensPropres(readFileSync(js, 'utf8'))); }
// Contrôle : plus aucun lien interne en .html dans les pages publiées.
for (const f of [...pages, ...villePages]) {
  const reste = readFileSync(join(OUT, f), 'utf8').match(/href="[a-z0-9-]+\.html[^"]*"/gi);
  if (reste) errors.push(`site/${f} : lien interne en .html (redirection) : ${[...new Set(reste)].join(', ')}`);
}
if (existsSync(join(SRC, ADMIN))) writeFileSync(join(OUT, ADMIN), readFileSync(join(SRC, ADMIN), 'utf8'));

// Fichiers texte : robots.txt, llms.txt, _headers (adresse du site injectée).
for (const f of TEXT_FILES) {
  if (!existsSync(join(SRC, f))) { errors.push(`src/${f} manquant`); continue; }
  const txt = readFileSync(join(SRC, f), 'utf8').replace(/\{\{SITE_URL\}\}/g, SITE_URL);
  if (/\{\{[A-Z_]+\}\}/.test(txt)) errors.push(`src/${f} : jeton non résolu`);
  writeFileSync(join(OUT, f), txt);
}

// sitemap.xml : une entrée par page réellement présente dans src/ (URL propre,
// identique à la balise canonical). lastmod = date du dernier commit du fichier.
const today = new Date().toISOString().slice(0, 10);
const lastmod = f => { try { return execFileSync('git', ['log', '-1', '--format=%cs', '--', existsSync(join(SRC, f)) ? join('src', f) : join('src', 'villes.json')], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || today; } catch { return today; } };
const sitemap = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
  + allPages.map(p => `  <url>\n    <loc>${SITE_URL}${pagePath(p)}</loc>\n    <lastmod>${lastmod(p)}</lastmod>\n  </url>`).join('\n')
  + '\n</urlset>\n';
writeFileSync(join(OUT, 'sitemap.xml'), sitemap);
fail();

// ---- 4. contrôle du résultat ---------------------------------------------------
for (const p of allPages) {
  const html = readFileSync(join(OUT, p), 'utf8');
  for (const [u] of html.matchAll(URL_RE)) if (foreign(hostOf(u))) errors.push(`site/${p} : URL absolue étrangère à siteUrl : ${u}`);
  for (const k of ['rel="canonical"', 'property="og:url"', 'property="og:image"', 'name="twitter:image"', 'class="ipx-sig"', 'href="/mentions-legales"', 'href="/confidentialite"'])
    if (!html.includes(k)) errors.push(`site/${p} : élément attendu absent (${k})`);
  if ((html.match(/class="ipx-sig"/g) || []).length !== 1) errors.push(`site/${p} : la signature doit apparaître exactement une fois`);
  // JSON-LD : chaque bloc doit être du JSON valide ; LocalBusiness partout, fil d'Ariane sur les pages internes.
  const types = [];
  for (const [, body] of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try { const d = JSON.parse(body); types.push(...[].concat(d['@type'])); }
    catch (e) { errors.push(`site/${p} : bloc JSON-LD invalide (${e.message})`); }
  }
  if (!types.includes('LocalBusiness')) errors.push(`site/${p} : JSON-LD LocalBusiness manquant (jeton {{JSONLD}} dans le <head>)`);
  // Aucun appel à Google Fonts (polices servies depuis assets/fonts/).
  if (/fonts\.(googleapis|gstatic)\.com/.test(html)) errors.push(`site/${p} : appel à Google Fonts — les polices doivent venir de assets/css/fonts.css`);
  // Module cookies : tout ou rien, selon ga4Id.
  const marques = ['assets/cookies/cookies-ga4.js', 'data-cc="show-preferencesModal"', "gtag('consent','default'"];
  const presentes = marques.filter(m => html.includes(m));
  if (GA4_ID && presentes.length !== marques.length) errors.push(`site/${p} : module cookies incomplet (ga4Id renseigné)`);
  if (!GA4_ID && (presentes.length || /googletagmanager|cookieconsent/i.test(html))) errors.push(`site/${p} : trace du module cookies alors que ga4Id est vide`);
  if (p !== 'index.html' && !types.includes('BreadcrumbList')) errors.push(`site/${p} : JSON-LD BreadcrumbList manquant (jeton {{BREADCRUMB}} dans le <head>)`);
}
for (const f of [...TEXT_FILES, 'sitemap.xml']) {
  const txt = readFileSync(join(OUT, f), 'utf8');
  for (const [u] of txt.matchAll(URL_RE)) if (foreign(hostOf(u))) errors.push(`site/${f} : URL absolue étrangère à siteUrl : ${u}`);
}
fail();
console.log(`✓ site/ généré — ${pages.length} pages + ${villePages.length} pages locales + sitemap.xml, robots.txt, llms.txt, _headers · siteUrl = ${SITE_URL} · signature IPPYX (5 nov. 2026, fond sombre) · GA4 + bandeau cookies : ${GA4_ID ? 'ACTIF (' + GA4_ID + ')' : 'désactivé (ga4Id vide)'}`);
