-- Massachusetts, Maine and New Jersey: try ScrapingDog first (residential proxy, 10 credits a read,
-- about 12,000 of the plan's 200,000 credits a month), and run the owner's Apify task only when it fails.
-- Needs SCRAPINGDOG_API_KEY in Cloudflare; without it these keep using Apify alone.
UPDATE sources SET parser_config = json_set(parser_config, '$.scrapingdog',
  json('{"url":"https://www.mass.gov/how-to/buy-a-surplus-antlerless-deer-permit","extract":"ma_table"}'))
WHERE id = 'ma-surplus';
UPDATE sources SET parser_config = json_set(parser_config, '$.scrapingdog',
  json('{"url":"https://www.maine.gov/ifw/hunting-trapping/hunting/species/deer/antlerless-deer-permit.html","extract":"me_notice"}'))
WHERE id = 'me-antlerless';
UPDATE sources SET parser_config = json_set(parser_config, '$.scrapingdog',
  json('{"url":"https://nj.aspirafocus.com/internetsales/HomeApi/GetAvailablePermits?speciesID=0","extract":"nj_feed","headers":{"Accept":"application/json","X-Requested-With":"ReactCall","Referer":"https://nj.aspirafocus.com/internetsales/Home/AvailablePermits"}}'))
WHERE id = 'nj-none';
