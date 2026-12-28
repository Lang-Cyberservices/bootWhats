<?php

declare(strict_types=1);

namespace Gestao;

/**
 * Unico ponto do painel que fala com o PM2.
 *
 * So enxerga os processos de PROCESSES: o servidor pode ter outros apps no mesmo PM2, entao
 * nada aqui usa o alvo `all`. O `pm2_env` do jlist traz as variaveis de ambiente dos processos
 * (segredos), por isso list() devolve apenas os campos escolhidos a dedo.
 */
final class Pm2
{
    public const PROCESSES = ['bootwhats', 'bootwhats-analyzer'];
    public const ACTIONS = ['start', 'stop', 'restart', 'reset'];

    private const TIMEOUT_SEC = 20;
    private const LOG_LINES = 200;
    private const LOG_MAX_BYTES = 262144;

    /** @var array{running:string,cli:string,bin:string}|null */
    private ?array $versionMismatch = null;

    /**
     * Preenchido quando o CLI avisa que a versao dele difere da do daemon em execucao.
     *
     * @return array{running:string,cli:string,bin:string}|null
     */
    public function versionMismatch(): ?array
    {
        return $this->versionMismatch;
    }

    /**
     * Uma entrada por processo de PROCESSES; `status` = `missing` quando o PM2 nao o conhece.
     *
     * @return array<string, array{status:string,pid:int,uptimeSec:?int,restarts:int,cpu:float,memory:int}>
     * @throws \RuntimeException quando o PM2 nao responde
     */
    public function list(): array
    {
        $raw = $this->rawList();
        $list = [];
        foreach (self::PROCESSES as $name) {
            $proc = $raw[$name] ?? null;
            $env = $proc['pm2_env'] ?? [];
            $status = $proc === null ? 'missing' : (string) ($env['status'] ?? 'unknown');
            $startedMs = (int) ($env['pm_uptime'] ?? 0);
            $list[$name] = [
                'status' => $status,
                'pid' => (int) ($proc['pid'] ?? 0),
                'uptimeSec' => $status === 'online' && $startedMs > 0
                    ? max(0, time() - intdiv($startedMs, 1000))
                    : null,
                'restarts' => (int) ($env['restart_time'] ?? 0),
                'cpu' => (float) ($proc['monit']['cpu'] ?? 0),
                'memory' => (int) ($proc['monit']['memory'] ?? 0),
            ];
        }
        return $list;
    }

    /**
     * @param string $action um de ACTIONS
     * @param string[] $targets subconjunto de PROCESSES
     * @throws \RuntimeException com a saida do PM2 quando o comando falha
     */
    public function run(string $action, array $targets): void
    {
        if (!in_array($action, self::ACTIONS, true) || $targets === [] || array_diff($targets, self::PROCESSES) !== []) {
            throw new \InvalidArgumentException('Acao ou processo invalido.');
        }

        $list = $this->list();
        $missing = array_values(array_filter($targets, static fn (string $t): bool => $list[$t]['status'] === 'missing'));
        $known = array_values(array_diff($targets, $missing));

        if ($action === 'start') {
            // `pm2 start <nome>` num processo que ja roda o reinicia; aqui iniciar so inicia.
            $known = array_values(array_filter($known, static fn (string $t): bool => !self::isRunning($list[$t]['status'])));
            if ($missing !== []) {
                $this->execOrFail(['start', self::projectRoot() . '/ecosystem.config.js', '--only', implode(',', $missing)]);
            }
        } elseif ($known === []) {
            throw new \RuntimeException('Processo nao registrado no PM2. Use Iniciar para registra-lo.');
        }

        if ($known === []) {
            return;
        }
        if ($action === 'reset') {
            // reset aceita um alvo por vez.
            foreach ($known as $name) {
                $this->execOrFail(['reset', $name]);
            }
            return;
        }
        $this->execOrFail([$action, ...$known]);
    }

    public static function isRunning(string $status): bool
    {
        return in_array($status, ['online', 'launching', 'stopping', 'waiting restart'], true);
    }

    /**
     * Ultimas linhas do log, no caminho que o proprio PM2 informa.
     *
     * @param string $stream `out` ou `err`
     */
    public function tailLog(string $process, string $stream): string
    {
        $env = $this->rawList()[$process]['pm2_env'] ?? null;
        if ($env === null || !in_array($process, self::PROCESSES, true)) {
            throw new \RuntimeException('Processo nao registrado no PM2.');
        }
        $path = (string) ($env[$stream === 'err' ? 'pm_err_log_path' : 'pm_out_log_path'] ?? '');
        if ($path === '' || !is_file($path)) {
            return '';
        }
        $file = @fopen($path, 'rb');
        if ($file === false) {
            throw new \RuntimeException('Sem permissao para ler o arquivo de log.');
        }
        $size = (int) (fstat($file)['size'] ?? 0);
        $offset = max(0, $size - self::LOG_MAX_BYTES);
        fseek($file, $offset);
        $text = (string) stream_get_contents($file, self::LOG_MAX_BYTES);
        fclose($file);

        $lines = explode("\n", rtrim($text));
        if ($offset > 0 && count($lines) > 1) {
            array_shift($lines); // o corte caiu no meio de uma linha
        }
        $text = implode("\n", array_slice($lines, -self::LOG_LINES));
        return self::stripAnsi($text);
    }

    private static function stripAnsi(string $text): string
    {
        return (string) preg_replace('/\x1b\[[0-9;?]*[A-Za-z]/', '', $text);
    }

    /** @return array<string, array<string, mixed>> por nome; contem segredos, nao sai da classe */
    private function rawList(): array
    {
        $output = $this->execOrFail(['jlist']);

        // O CLI pode escrever avisos antes do JSON ("[PM2] Spawning...", ">>>> In-memory PM2...").
        preg_match_all('/^\[/m', $output, $matches, PREG_OFFSET_CAPTURE);
        foreach ($matches[0] as [, $offset]) {
            $decoded = json_decode(substr($output, $offset), true);
            if (is_array($decoded)) {
                return array_column($decoded, null, 'name');
            }
        }
        throw new \RuntimeException('Resposta inesperada do PM2.');
    }

    /** @param string[] $args */
    private function execOrFail(array $args): string
    {
        $bin = self::binary();
        $home = self::home();
        // Ambiente minimo de proposito: Config::env() faz putenv do .env inteiro neste processo, e
        // um app registrado daqui guardaria esses valores, ignorando mudancas futuras no .env.
        $env = [
            'HOME' => $home,
            'USER' => self::user(),
            'PATH' => dirname($bin) . ':' . (getenv('PATH') ?: '/usr/local/bin:/usr/bin:/bin'),
        ];
        $pm2Home = Config::env('PM2_HOME');
        if ($pm2Home !== null) {
            $env['PM2_HOME'] = $pm2Home;
        }

        // Arquivos em vez de pipes: sem deadlock, e um daemon recem-criado nao segura a leitura.
        $stdout = tmpfile();
        $stderr = tmpfile();
        $process = proc_open(
            ['timeout', (string) self::TIMEOUT_SEC, $bin, ...$args],
            [0 => ['file', '/dev/null', 'r'], 1 => $stdout, 2 => $stderr],
            $pipes,
            self::projectRoot(),
            $env
        );
        if ($process === false) {
            throw new \RuntimeException('Nao foi possivel executar o PM2.');
        }
        $exitCode = proc_close($process);
        rewind($stdout);
        rewind($stderr);
        $out = (string) stream_get_contents($stdout);
        $err = (string) stream_get_contents($stderr);

        // Ancorado no inicio da linha: o JSON do jlist traz textos dos processos e nao pode casar.
        if (preg_match('/^In memory PM2 version: (\S+)\s+^Local PM2 version: (\S+)/m', self::stripAnsi($out . "\n" . $err), $m)) {
            $this->versionMismatch = ['running' => $m[1], 'cli' => $m[2], 'bin' => $bin];
        }
        if ($exitCode === 124) {
            throw new \RuntimeException('O PM2 nao respondeu em ' . self::TIMEOUT_SEC . ' s.');
        }
        if ($exitCode !== 0) {
            // A saida do jlist pode trazer segredos; so o stderr dele e exibivel.
            $detail = trim($args[0] === 'jlist' ? $err : $err . "\n" . $out);
            $detail = self::stripAnsi($detail);
            throw new \RuntimeException($detail !== '' ? mb_strimwidth($detail, 0, 600, '...') : "O PM2 falhou (codigo $exitCode).");
        }
        return $out;
    }

    /** PM2_BIN, ou o PM2 mais novo entre as versoes do Node instaladas pelo nvm. */
    private static function binary(): string
    {
        $configured = Config::env('PM2_BIN');
        if ($configured !== null) {
            if (!is_executable($configured)) {
                throw new \RuntimeException('PM2_BIN aponta para um arquivo que nao existe ou nao e executavel.');
            }
            return $configured;
        }

        $best = null;
        $bestVersion = '0';
        foreach (glob(self::home() . '/.nvm/versions/node/*/bin/pm2') ?: [] as $bin) {
            $package = json_decode((string) @file_get_contents(dirname($bin, 2) . '/lib/node_modules/pm2/package.json'), true);
            $version = (string) ($package['version'] ?? '0');
            if ($best === null || version_compare($version, $bestVersion, '>')) {
                $best = $bin;
                $bestVersion = $version;
            }
        }
        if ($best === null) {
            throw new \RuntimeException('PM2 nao encontrado. Defina PM2_BIN no .env com o caminho do executavel.');
        }
        return $best;
    }

    private static function home(): string
    {
        return getenv('HOME') ?: (string) (self::account()['dir'] ?? '');
    }

    private static function user(): string
    {
        return getenv('USER') ?: (string) (self::account()['name'] ?? '');
    }

    /** @return array<string, mixed> */
    private static function account(): array
    {
        return function_exists('posix_getpwuid') ? (posix_getpwuid(posix_geteuid()) ?: []) : [];
    }

    private static function projectRoot(): string
    {
        return dirname(__DIR__, 3);
    }
}
