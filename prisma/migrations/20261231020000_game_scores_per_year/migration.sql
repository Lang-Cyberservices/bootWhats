-- O /rank passa a ser anual: uma linha de placar por pessoa, jogo e ano.
-- Tudo o que existe até aqui foi jogado em 2026 (os jogos nasceram em agosto).
ALTER TABLE `game_scores` ADD COLUMN `year` INTEGER NOT NULL DEFAULT 2026;
ALTER TABLE `game_scores` ALTER COLUMN `year` DROP DEFAULT;

CREATE UNIQUE INDEX `game_scores_chatId_authorId_gameType_year_key` ON `game_scores`(`chatId`, `authorId`, `gameType`, `year`);
DROP INDEX `game_scores_chatId_authorId_gameType_key` ON `game_scores`;
