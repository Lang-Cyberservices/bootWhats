<?php

declare(strict_types=1);

namespace Gestao;

/** Regras de saude comuns ao /status e a pagina de conexao. */
final class BotHealth
{
    /** O heartbeat sai a cada 15 s (BOT_STATUS_HEARTBEAT_MS); quatro perdidos = processo fora. */
    public const STALE_AFTER_SEC = 60;
    /** O WhatsApp renova o QR a cada ~20 s; mais velho que isso ja nao serve para escanear. */
    public const QR_MAX_AGE_SEC = 60;

    /** Estado => [texto, cor do selo]. */
    private const LABELS = [
        'ready' => ['Conectado', 'success'],
        'qr' => ['Aguardando leitura do QR', 'warning'],
        'authenticated' => ['Autenticado, sincronizando', 'info'],
        'starting' => ['Iniciando', 'info'],
        'reconnecting' => ['Reconectando', 'info'],
        'disconnected' => ['Desconectado', 'danger'],
        'logout' => ['Sessao encerrada', 'danger'],
        'stopped' => ['Parado', 'danger'],
        'offline' => ['Processo fora do ar', 'danger'],
        'unknown' => ['Sem dados', 'secondary'],
    ];

    /** @return array{0:string,1:string} texto e cor do selo do estado */
    public static function label(string $state): array
    {
        return self::LABELS[$state] ?? [$state, 'secondary'];
    }

    /** @param array<string, mixed>|null $row */
    public static function isAlive(?array $row): bool
    {
        return $row !== null
            && $row['heartbeatAgeSec'] !== null
            && (int) $row['heartbeatAgeSec'] < self::STALE_AFTER_SEC;
    }

    /** Estado gravado, ou `offline` quando o heartbeat parou (o estado gravado ficou velho). */
    public static function effectiveState(?array $row): string
    {
        if ($row === null) {
            return 'unknown';
        }
        return self::isAlive($row) ? (string) $row['state'] : 'offline';
    }

    /** @param array<string, mixed>|null $row */
    public static function isHealthy(?array $row): bool
    {
        return self::effectiveState($row) === 'ready';
    }

    /** @param array<string, mixed>|null $row */
    public static function freshQr(?array $row): ?string
    {
        if (self::effectiveState($row) !== 'qr' || empty($row['qr']) || $row['qrAgeSec'] === null) {
            return null;
        }
        return (int) $row['qrAgeSec'] < self::QR_MAX_AGE_SEC ? (string) $row['qr'] : null;
    }

    /** DATETIME do Prisma (UTC, sem fuso) -> ISO 8601 com Z. */
    public static function isoUtc(?string $value): ?string
    {
        if ($value === null || $value === '') {
            return null;
        }
        $date = \DateTimeImmutable::createFromFormat('!Y-m-d H:i:s.u', $value, new \DateTimeZone('UTC'))
            ?: \DateTimeImmutable::createFromFormat('!Y-m-d H:i:s', $value, new \DateTimeZone('UTC'));
        return $date ? $date->format('Y-m-d\TH:i:s\Z') : null;
    }

    /** DATETIME do Prisma (UTC) -> horario de Brasilia para exibir no painel. */
    public static function local(?string $value): string
    {
        $iso = self::isoUtc($value);
        if ($iso === null) {
            return '-';
        }
        return (new \DateTimeImmutable($iso))
            ->setTimezone(new \DateTimeZone('America/Sao_Paulo'))
            ->format('d/m/Y H:i:s');
    }

    public static function duration(?int $seconds): string
    {
        if ($seconds === null) {
            return '-';
        }
        if ($seconds < 60) {
            return $seconds . 's';
        }
        if ($seconds < 3600) {
            return intdiv($seconds, 60) . 'min';
        }
        if ($seconds < 86400) {
            return intdiv($seconds, 3600) . 'h ' . intdiv($seconds % 3600, 60) . 'min';
        }
        return intdiv($seconds, 86400) . 'd ' . intdiv($seconds % 86400, 3600) . 'h';
    }
}
