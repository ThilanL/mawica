# E2B B5 sandbox window: point THIS terminal at the dedicated local database (never the dev or test databases).
#   source scripts/e2b-b5-env.sh
# Derives the URL from .env.local's DATABASE_URL (same local cluster and role), replacing only the database name. Prints no credential.
# Next.js and the scripts keep an already-exported DATABASE_URL (.env.local never overrides it), so `npm run dev` started from this
# terminal uses the B5 database.
export MAWICA_B5_DB="mawica_e2b5_sandbox_20261202"
DATABASE_URL="$(node -e 'const fs=require("fs");const l=fs.readFileSync(".env.local","utf8").split("\n").find(x=>x.startsWith("DATABASE_URL="));if(!l){process.exit(2)}const u=new URL(l.slice(13).trim().replace(/^"|"$/g,""));if(!["127.0.0.1","localhost"].includes(u.hostname)||u.port!=="5433"){process.exit(3)}u.pathname="/"+process.env.MAWICA_B5_DB;process.stdout.write(u.toString())')" || { echo "refused: could not derive a local 5433 DATABASE_URL"; return 1 2>/dev/null || exit 1; }
export DATABASE_URL
echo "B5 database for this terminal: $MAWICA_B5_DB (127.0.0.1:5433)"
