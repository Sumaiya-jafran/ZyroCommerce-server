# Seed data

## bd-locations.json

Bangladesh's 8 divisions, 64 districts, 495 upazilas and 12 city corporations, with Bangla names. City corporations are stored as upazila rows with `isCityCorporation: true` (ids 10001 to 10012), so shoppers in Dhaka, Chattogram and the other cities can pick their city area.

- Taken from [nuhil/bangladesh-geocode](https://github.com/nuhil/bangladesh-geocode), commit `c4b950b5cd2a65d42d75b12f7fad459e12777df6`, retrieved 2026-11-29. The repository is MIT licensed (`bd-locations.LICENSE.txt`).
- That repository takes names and codes from the Bangladesh Bureau of Statistics (BBS), published as _Bangladesh - Subnational Administrative Boundaries (COD-AB)_ by UN OCHA on the Humanitarian Data Exchange (https://data.humdata.org/dataset/cod-ab-bgd), licensed CC BY-IGO. Attribution: "Source: Bangladesh Bureau of Statistics (BBS), via UN OCHA HDX."

To refresh: regenerate the JSON from a newer commit of that repository, then run `npm run db:seed`. Seeding upserts by id, so existing addresses and orders (which store names as text) are unaffected.
