<?php

declare(strict_types=1);

namespace Gestao\Repositories;

use PDO;

/**
 * Leitura de bot_status / bot_connection_events / bot_commands (gravados por services/BotStatus.js).
 *
 * O Prisma grava DateTime em UTC, entao as idades sao calculadas no SQL contra UTC_TIMESTAMP()
 * em vez de NOW() (que segue o fuso do servidor).
 */
final class BotStatusRepository
{
    public function __construct(private PDO $pdo)
    {
    }

    /** @return array<string, mixed>|null */
    public function find(string $process): ?array
    {
        $stmt = $this->pdo->prepare(
            'SELECT *,
                TIMESTAMPDIFF(SECOND, lastHeartbeatAt, UTC_TIMESTAMP()) AS heartbeatAgeSec,
                TIMESTAMPDIFF(SECOND, lastMessageAt, UTC_TIMESTAMP()) AS lastMessageAgeSec,
                TIMESTAMPDIFF(SECOND, readyAt, UTC_TIMESTAMP()) AS readyAgeSec,
                TIMESTAMPDIFF(SECOND, qrAt, UTC_TIMESTAMP()) AS qrAgeSec
             FROM bot_status WHERE process = :process'
        );
        $stmt->execute(['process' => $process]);
        $row = $stmt->fetch();
        return $row === false ? null : $row;
    }

    /** @return array<int, array{id:int,event:string,detail:?string,createdAt:string}> */
    public function recentEvents(int $limit): array
    {
        $stmt = $this->pdo->prepare('SELECT id, event, detail, createdAt FROM bot_connection_events ORDER BY id DESC LIMIT :limit');
        $stmt->bindValue(':limit', $limit, PDO::PARAM_INT);
        $stmt->execute();
        return $stmt->fetchAll();
    }

    /**
     * Filtra por status + createdAt para usar o indice (status, createdAt) da fila.
     * @return array{pending:int,processing:int,oldestPendingAgeSec:?int,failedLastDay:int}
     */
    public function queueStats(): array
    {
        $row = $this->pdo->query(
            "SELECT
                SUM(status = 'pending') AS pending,
                SUM(status = 'processing') AS processing,
                TIMESTAMPDIFF(SECOND, MIN(CASE WHEN status = 'pending' THEN createdAt END), UTC_TIMESTAMP()) AS oldestPendingAgeSec,
                SUM(status = 'failed') AS failedLastDay
             FROM media_analysis_jobs
             WHERE status IN ('pending', 'processing')
                OR (status = 'failed' AND createdAt > UTC_TIMESTAMP() - INTERVAL 1 DAY)"
        )->fetch();

        return [
            'pending' => (int) ($row['pending'] ?? 0),
            'processing' => (int) ($row['processing'] ?? 0),
            'oldestPendingAgeSec' => isset($row['oldestPendingAgeSec']) ? (int) $row['oldestPendingAgeSec'] : null,
            'failedLastDay' => (int) ($row['failedLastDay'] ?? 0),
        ];
    }

    /** Nao enfileira um segundo pedido igual enquanto o anterior nao foi atendido. */
    public function requestCommand(string $command, ?string $requestedBy): bool
    {
        $stmt = $this->pdo->prepare("SELECT COUNT(*) FROM bot_commands WHERE command = :command AND status IN ('pending', 'running')");
        $stmt->execute(['command' => $command]);
        if ((int) $stmt->fetchColumn() > 0) {
            return false;
        }

        $stmt = $this->pdo->prepare(
            'INSERT INTO bot_commands (command, requestedBy, createdAt) VALUES (:command, :requestedBy, UTC_TIMESTAMP(3))'
        );
        $stmt->execute(['command' => $command, 'requestedBy' => $requestedBy]);
        return true;
    }

    /** @return array{id:int,command:string,requestedBy:?string,status:string,result:?string,createdAt:string,processedAt:?string}|null */
    public function latestCommand(): ?array
    {
        $row = $this->pdo->query('SELECT * FROM bot_commands ORDER BY id DESC LIMIT 1')->fetch();
        return $row === false ? null : $row;
    }
}
