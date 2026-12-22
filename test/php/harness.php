<?php
declare(strict_types=1);
/**
 * Test harness for `npm run test:php`: no PHPUnit, just PHP.
 * Starts the site on PHP's built-in server with a fresh private directory, starts the fake
 * Stripe, and gives the suites an HTTP client, direct database access and a few assertions.
 */

final class T
{
    public static int $tests = 0;
    public static int $failed = 0;
    public static int $checks = 0;
    /** @var string[] */
    public static array $failures = [];
    public static ?string $only = null;
    private static array $current = [];

    public static function test(string $name, callable $fn): void
    {
        if (self::$only !== null && stripos($name, self::$only) === false) {
            return;
        }
        self::$tests++;
        self::$current = [];
        $t0 = microtime(true);
        try {
            $fn();
        } catch (Throwable $e) {
            self::$current[] = get_class($e) . ': ' . $e->getMessage() . ' (' . basename($e->getFile()) . ':' . $e->getLine() . ')';
        }
        $ms = (int) round((microtime(true) - $t0) * 1000);
        if (self::$current) {
            self::$failed++;
            echo "not ok - $name ({$ms} ms)\n";
            foreach (self::$current as $f) {
                echo "    $f\n";
                self::$failures[] = "$name: $f";
            }
        } else {
            echo "ok - $name ({$ms} ms)\n";
        }
    }

    public static function ok(mixed $cond, string $what): bool
    {
        self::$checks++;
        if (!$cond) {
            $bt = debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS, 2);
            $at = $bt[0];
            foreach ($bt as $frame) {
                if (($frame['file'] ?? '') !== __FILE__) {
                    $at = $frame;
                    break;
                }
            }
            self::$current[] = $what . ' (' . basename((string) ($at['file'] ?? '')) . ':' . ($at['line'] ?? 0) . ')';
        }
        return (bool) $cond;
    }

    public static function eq(mixed $actual, mixed $expected, string $what): bool
    {
        return self::ok($actual === $expected, $what . ': expected ' . self::show($expected) . ', got ' . self::show($actual));
    }

    public static function show(mixed $v): string
    {
        $s = json_encode($v, JSON_UNESCAPED_SLASHES);
        return $s === false ? gettype($v) : (strlen($s) > 300 ? substr($s, 0, 300) . '...' : $s);
    }

    /** Status and error code of a response in one check. */
    public static function fails(array $res, int $status, string $code, string $what): bool
    {
        return self::ok(
            $res['status'] === $status && ($res['json']['ok'] ?? null) === false && ($res['json']['error']['code'] ?? null) === $code
            && is_string($res['json']['error']['message'] ?? null) && $res['json']['error']['message'] !== '',
            "$what: expected $status $code, got {$res['status']} " . substr((string) $res['body'], 0, 200)
        );
    }

    public static function passes(array $res, string $what): bool
    {
        return self::ok($res['status'] === 200 && ($res['json']['ok'] ?? null) === true, "$what: expected 200 ok, got {$res['status']} " . substr((string) $res['body'], 0, 200));
    }
}

/** One browser: remembers the session cookie. */
final class Client
{
    public ?string $cookie = null;
    /** Send from this local address (127.0.0.2 ...) so the server sees another visitor address. */
    public ?string $from = null;

    public function __construct(public string $base)
    {
    }

    /** @return array{status:int,headers:array<string,string[]>,body:string,json:mixed,ms:float} */
    public function request(string $method, string $path, mixed $body = null, array $headers = []): array
    {
        $ch = $this->handle($method, $path, $body, $headers);
        $t0 = microtime(true);
        $raw = curl_exec($ch);
        $res = self::parse($ch, $raw === false ? '' : (string) $raw, microtime(true) - $t0);
        curl_close($ch);
        $this->absorb($res);
        return $res;
    }

    public function get(string $path, array $headers = []): array
    {
        return $this->request('GET', $path, null, $headers);
    }

    /** A POST the way the site sends it: JSON, with the X-SSP header. */
    public function post(string $path, mixed $body = [], array $headers = []): array
    {
        return $this->request('POST', $path, $body, $headers + ['X-SSP' => '1', 'Content-Type' => 'application/json']);
    }

    public function handle(string $method, string $path, mixed $body, array $headers): CurlHandle
    {
        $ch = curl_init($this->base . $path);
        $h = [];
        foreach ($headers as $k => $v) {
            if ($v !== null) {
                $h[] = "$k: $v";
            }
        }
        if ($this->cookie !== null && !isset($headers['Cookie'])) {
            $h[] = 'Cookie: ssp_s=' . $this->cookie;
        }
        $h[] = 'Expect:';
        if ($this->from !== null) {
            curl_setopt($ch, CURLOPT_INTERFACE, $this->from);
        }
        curl_setopt_array($ch, [
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_HEADER => true,
            CURLOPT_HTTPHEADER => $h,
            CURLOPT_TIMEOUT => 30,
            CURLOPT_PROXY => '',
            CURLOPT_NOBODY => $method === 'HEAD',
        ]);
        if ($body !== null) {
            curl_setopt($ch, CURLOPT_POSTFIELDS, is_string($body) ? $body : json_encode($body === [] ? new stdClass() : $body));
        }
        return $ch;
    }

    public static function parse(CurlHandle $ch, string $raw, float $seconds): array
    {
        $size = (int) curl_getinfo($ch, CURLINFO_HEADER_SIZE);
        $head = substr($raw, 0, $size);
        $body = substr($raw, $size);
        $headers = [];
        foreach (explode("\r\n", $head) as $line) {
            if (str_contains($line, ':')) {
                [$k, $v] = explode(':', $line, 2);
                $headers[strtolower(trim($k))][] = trim($v);
            }
        }
        return ['status' => (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE), 'headers' => $headers, 'body' => $body, 'json' => json_decode($body, true), 'ms' => $seconds * 1000];
    }

    public function absorb(array $res): void
    {
        foreach ($res['headers']['set-cookie'] ?? [] as $c) {
            if (preg_match('/^ssp_s=([^;]*)/', $c, $m)) {
                $this->cookie = $m[1] === '' || $m[1] === 'deleted' ? null : $m[1];
            }
        }
    }
}

/** Everything the suites share. */
final class Env
{
    public static string $root;
    public static string $tmp;
    public static string $priv;
    /** Number of JSON files in the working tree's site/data when the run began (-1: no such folder). */
    public static int $siteDataBefore = -1;
    public static string $base;
    public static string $stripeBase;
    public static string $stripeDir;
    /** @var array<int,array{proc:resource,pid:int}> */
    public static array $procs = [];
    private static int $userSeq = 0;
    private static ?PDO $pdo = null;

    public static function freePort(): int
    {
        $s = stream_socket_server('tcp://127.0.0.1:0');
        $name = stream_socket_get_name($s, false);
        fclose($s);
        return (int) substr($name, strrpos($name, ':') + 1);
    }

    /** Start a PHP built-in server and wait until it answers. Returns its base URL. */
    public static function serve(array $args, array $env, string $log, int $workers = 1): string
    {
        $port = self::freePort();
        $cmd = array_merge([PHP_BINARY, '-d', 'display_errors=0', '-S', "127.0.0.1:$port"], $args);
        $full = $env + ['PATH' => (string) getenv('PATH'), 'PHP_CLI_SERVER_WORKERS' => (string) $workers];
        $proc = proc_open($cmd, [0 => ['file', '/dev/null', 'r'], 1 => ['file', $log, 'a'], 2 => ['file', $log, 'a']], $pipes, self::$root, $full);
        if (!is_resource($proc)) {
            throw new RuntimeException('could not start php -S');
        }
        self::$procs[] = ['proc' => $proc, 'pid' => (int) proc_get_status($proc)['pid']];
        for ($i = 0; $i < 100; $i++) {
            $c = @fsockopen('127.0.0.1', $port, $errno, $errstr, 0.2);
            if ($c !== false) {
                fclose($c);
                return "http://127.0.0.1:$port";
            }
            usleep(50000);
        }
        throw new RuntimeException("php -S did not come up on port $port (see $log)");
    }

    public static function stop(?string $base = null): void
    {
        foreach (self::$procs as $i => $p) {
            if ($base !== null && !str_contains((string) (proc_get_status($p['proc'])['command'] ?? ''), substr($base, 7))) {
                continue;
            }
            @exec('pkill -TERM -P ' . $p['pid'] . ' 2>/dev/null');
            @proc_terminate($p['proc']);
            @proc_close($p['proc']);
            unset(self::$procs[$i]);
        }
    }

    public static function client(?string $base = null): Client
    {
        return new Client($base ?? self::$base);
    }

    public static function db(): PDO
    {
        if (self::$pdo === null) {
            self::$pdo = new PDO('sqlite:' . self::$priv . '/ssp.sqlite', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
            self::$pdo->exec('PRAGMA busy_timeout = 5000');
            self::$pdo->exec('PRAGMA foreign_keys = ON');
        }
        return self::$pdo;
    }

    public static function sql(string $sql, array $args = []): array
    {
        $st = self::db()->prepare($sql);
        $st->execute($args);
        return $st->fetchAll();
    }

    public static function val(string $sql, array $args = []): mixed
    {
        $rows = self::sql($sql, $args);
        return $rows ? array_values($rows[0])[0] : null;
    }

    public static function userRow(string $email): ?array
    {
        return self::sql('SELECT * FROM users WHERE email = ?', [strtolower($email)])[0] ?? null;
    }

    /** Forget every rate-limit hit (all the test browsers share 127.0.0.1). */
    public static function resetRates(): void
    {
        self::db()->exec('DELETE FROM rate_events');
    }

    /** Shift the server's clock by this many seconds from the real time (0 = real time). */
    public static function clock(int $offset): void
    {
        if ($offset === 0) {
            @unlink(self::$priv . '/test-clock');
        } else {
            file_put_contents(self::$priv . '/test-clock', (string) $offset);
        }
    }

    public static function email(string $tag = 'user'): string
    {
        return $tag . (++self::$userSeq) . '@example.com';
    }

    /** A fresh signed-in account. Returns [client, email, register response]. */
    public static function signup(string $tag = 'user', string $password = 'correct horse 1'): array
    {
        self::db()->exec("DELETE FROM rate_events WHERE bucket IN ('register_ip', 'trial_ip')"); // the suites share one address
        $c = self::client();
        $email = self::email($tag);
        $res = $c->post('/api/register.php', ['email' => $email, 'password' => $password]);
        if ($res['status'] !== 200) {
            throw new RuntimeException('signup failed: ' . $res['body']);
        }
        return [$c, $email, $res];
    }

    /** A signed-in admin (made directly in the database; the claim flow has its own tests). */
    public static function admin(): Client
    {
        static $admin = null;
        static $email = null;
        $me = $admin === null ? null : ($admin->get('/api/me.php')['json']['user'] ?? null);
        if ($me === null) {
            [$admin, $email] = self::signup('owner');
        }
        if ($me === null || $me['admin'] !== true) {
            self::db()->prepare('UPDATE users SET is_admin = 1 WHERE email = ?')->execute([$email]);
        }
        return $admin;
    }

    // ----- fake Stripe -----

    public static function stripeState(): array
    {
        return json_decode((string) file_get_contents(self::$stripeBase . '/__state'), true);
    }

    public static function stripeSet(array $path, mixed $value): void
    {
        $ctx = stream_context_create(['http' => ['method' => 'POST', 'header' => "Content-Type: application/json\r\n", 'content' => json_encode(['path' => $path, 'value' => $value])]]);
        file_get_contents(self::$stripeBase . '/__set', false, $ctx);
    }

    /** Requests the fake has seen, newest last, optionally only those whose "METHOD path" starts with $prefix. */
    public static function stripeRequests(string $prefix = ''): array
    {
        return array_values(array_filter(self::stripeState()['requests'], static fn ($r) => str_starts_with($r['method'] . ' ' . $r['path'], $prefix)));
    }

    public static function stripeClearRequests(): void
    {
        self::stripeSet(['requests'], []);
    }

    /** The signing secret Stripe "returned" for our webhook endpoint. */
    public static function webhookSecret(): string
    {
        $hooks = self::stripeState()['webhooks'];
        return (string) end($hooks)['secret'];
    }

    /** Send an event to api/webhook.php. $opt: secret, t (timestamp), header (whole Stripe-Signature), id, created, livemode. */
    public static function webhook(string $type, array $object, array $opt = []): array
    {
        static $seq = 0;
        $event = [
            'id' => $opt['id'] ?? ('evt_test_' . (++$seq) . '_' . bin2hex(random_bytes(4))),
            'object' => 'event',
            'type' => $type,
            'created' => $opt['created'] ?? time(),
            'livemode' => $opt['livemode'] ?? false,
            'data' => ['object' => $object],
        ];
        $payload = json_encode($event);
        $t = $opt['t'] ?? time();
        $sig = hash_hmac('sha256', $t . '.' . $payload, $opt['secret'] ?? self::webhookSecret());
        $header = $opt['header'] ?? "t=$t,v1=$sig";
        $header = str_replace(['{t}', '{sig}'], [(string) $t, $sig], $header);
        return self::client()->request('POST', '/api/webhook.php', $payload, ['Content-Type' => 'application/json', 'Stripe-Signature' => $header]);
    }

    /** A Stripe subscription object, also stored in the fake so a direct read returns the same. */
    /** The product this site created at (fake) Stripe when it was connected. */
    public static function productId(): string
    {
        return (string) (self::val("SELECT value FROM settings WHERE key = 'stripe_product_id'") ?? 'prod_not_connected');
    }

    /** Create a subscription at the fake Stripe, as if the customer had paid for this site's product. */
    public static function subscription(string $id, string $customer, int $userId, array $over = []): array
    {
        $sub = $over + [
            'id' => $id, 'object' => 'subscription', 'customer' => $customer, 'status' => 'active', 'created' => time(),
            'current_period_end' => time() + 30 * 86400, 'cancel_at_period_end' => false, 'cancel_at' => null,
            'metadata' => ['user_id' => (string) $userId],
            'items' => ['data' => [['price' => ['unit_amount' => 499, 'currency' => 'usd', 'product' => self::productId()]]]],
        ];
        self::stripeSet(['subscriptions', $id], $sub);
        return $sub;
    }
}

/** Run several requests at the same moment. Returns the parsed responses in order. */
function parallel(array $handles): array
{
    $mh = curl_multi_init();
    foreach ($handles as $h) {
        curl_multi_add_handle($mh, $h);
    }
    do {
        $status = curl_multi_exec($mh, $running);
        if ($running) {
            curl_multi_select($mh, 1.0);
        }
    } while ($running && $status === CURLM_OK);
    $out = [];
    foreach ($handles as $h) {
        $out[] = Client::parse($h, (string) curl_multi_getcontent($h), 0.0);
        curl_multi_remove_handle($mh, $h);
        curl_close($h);
    }
    curl_multi_close($mh);
    return $out;
}
