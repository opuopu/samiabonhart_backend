-- CreateTable
CREATE TABLE "genres" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "synonyms" TEXT[],
    "position" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "genres_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "creator_genres" (
    "creatorId" TEXT NOT NULL,
    "genreId" TEXT NOT NULL,

    CONSTRAINT "creator_genres_pkey" PRIMARY KEY ("creatorId","genreId")
);

-- CreateTable
CREATE TABLE "user_genres" (
    "userId" TEXT NOT NULL,
    "genreId" TEXT NOT NULL,

    CONSTRAINT "user_genres_pkey" PRIMARY KEY ("userId","genreId")
);

-- A name is unique without case. Prisma cannot describe this index.
CREATE UNIQUE INDEX "genres_name_lower_key" ON "genres"(LOWER("name"));

-- CreateIndex
CREATE INDEX "creator_genres_genreId_idx" ON "creator_genres"("genreId");

-- CreateIndex
CREATE INDEX "user_genres_genreId_idx" ON "user_genres"("genreId");

-- AddForeignKey
ALTER TABLE "creator_genres" ADD CONSTRAINT "creator_genres_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creator_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "creator_genres" ADD CONSTRAINT "creator_genres_genreId_fkey" FOREIGN KEY ("genreId") REFERENCES "genres"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_genres" ADD CONSTRAINT "user_genres_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_genres" ADD CONSTRAINT "user_genres_genreId_fkey" FOREIGN KEY ("genreId") REFERENCES "genres"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The client's starting list (2026-12-20). Managed in the admin panel after this.
INSERT INTO "genres" ("id", "name", "synonyms", "position", "updatedAt") VALUES
  ('5496f6e2-be24-5e69-89d2-71e4b147fa04', 'Fitness', ARRAY['workout','gym','exercise','training','yoga','pilates','crossfit','bodybuilding','personal trainer'], 10, CURRENT_TIMESTAMP),
  ('493f6cb9-d46a-535a-a891-a4d5b42f0c0b', 'Lifestyle', ARRAY['daily life','day in the life','vlog','routine','home life'], 20, CURRENT_TIMESTAMP),
  ('cd3668b5-5c43-5614-a91b-719f2869e157', 'Fashion', ARRAY['style','outfit','outfits','clothes','clothing','streetwear','model','modeling','lookbook'], 30, CURRENT_TIMESTAMP),
  ('842995d6-60db-5262-96a4-70e054340eae', 'Beauty', ARRAY['makeup','skincare','hair','nails','cosmetics','salon','barber','lashes'], 40, CURRENT_TIMESTAMP),
  ('2c2e2b15-7d43-5f7b-8054-a26dcd50b9d6', 'Food and drink', ARRAY['restaurant','recipe','cooking','chef','coffee','cafe','bar','baking','foodie','cocktail'], 50, CURRENT_TIMESTAMP),
  ('9a06950c-ba76-5efb-b337-e2ff9cb1c9fe', 'Travel', ARRAY['trip','vacation','hotel','tourism','adventure','destination','holiday'], 60, CURRENT_TIMESTAMP),
  ('c66346f7-c62b-5c7d-b8a0-564e5998417b', 'Dance and trends', ARRAY['dancing','dancer','choreography','trend','trends','viral','transition','tiktok dance'], 70, CURRENT_TIMESTAMP),
  ('d5e163d0-7279-53cb-b38d-096b6c17cf7f', 'Music and nightlife', ARRAY['musician','singer','band','dj','concert','club','party','rapper','live music'], 80, CURRENT_TIMESTAMP),
  ('6c4e675b-b3c7-580b-a2b6-b3966a3474aa', 'Events and weddings', ARRAY['wedding','bride','birthday','engagement','ceremony','event','baby shower','graduation'], 90, CURRENT_TIMESTAMP),
  ('6564466b-8381-5b54-95af-7668320b173a', 'Business and brands', ARRAY['brand','small business','marketing','product','ugc','ads','company','corporate','branding'], 100, CURRENT_TIMESTAMP),
  ('733667e2-6a70-5d7f-9913-03828c7350ae', 'Real estate and home', ARRAY['realtor','house','apartment','property','interior','home decor','airbnb','renovation'], 110, CURRENT_TIMESTAMP),
  ('ceabacdb-8b7b-5ded-8d41-2e9800704db6', 'Family and kids', ARRAY['baby','children','child','parents','parenting','mom','dad','maternity','newborn'], 120, CURRENT_TIMESTAMP),
  ('d22fa7e7-377e-5fcf-a51d-cf72524daa1e', 'Pets', ARRAY['dog','cat','puppy','kitten','animal','animals'], 130, CURRENT_TIMESTAMP),
  ('df699a91-ff30-51f6-b82c-3df3dc7157b3', 'Health and wellness', ARRAY['mental health','meditation','nutrition','self care','spa','therapy','healthy'], 140, CURRENT_TIMESTAMP),
  ('d7fe4fc4-4328-5514-9c19-72fe8bc24bdd', 'Sports', ARRAY['football','basketball','soccer','baseball','tennis','golf','athlete','team','boxing','running'], 150, CURRENT_TIMESTAMP),
  ('23effe01-6889-58f8-931b-6d7d487d67bf', 'Comedy and skits', ARRAY['funny','comedian','humor','joke','sketch','prank','acting'], 160, CURRENT_TIMESTAMP),
  ('1184b635-fa22-55fa-8844-e2f6d63163cf', 'Education and coaching', ARRAY['teacher','tutor','coach','lesson','course','learning','how to','tips','school'], 170, CURRENT_TIMESTAMP),
  ('8902168e-e5b8-54b0-90e8-cad0c5fd90bf', 'Cars and automotive', ARRAY['car','auto','vehicle','motorcycle','bike','truck','garage','racing'], 180, CURRENT_TIMESTAMP),
  ('02eea742-c12d-50ca-8b68-99a4a29da61e', 'Tech and gaming', ARRAY['technology','gamer','video games','gadgets','software','app','computer','streaming','esports'], 190, CURRENT_TIMESTAMP),
  ('1ee954a4-e76b-5236-95da-2ce4bfdc505f', 'Faith and community', ARRAY['church','religion','christian','muslim','ministry','charity','volunteer','nonprofit','spiritual'], 200, CURRENT_TIMESTAMP);
