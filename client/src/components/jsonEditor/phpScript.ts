export const phpScript = {
	command:["php", "-q", "-d", "html_errors=0", "-d", "display_errors=stderr", "-f", "/script.php"], name:"script.php",
	header:"<?php\nfunction transform($data) {\n",
	footer:String.raw`
}

// PHP in the pinned WASI module has 32-bit ints and no BCMath/GMP. Keep
// the original token for output and only expand exponents for arithmetic.
final class ExactDecimal implements JsonSerializable {
    public function __construct(private readonly string $raw) {
        if (!preg_match('/\A-?(?:0|[1-9][0-9]*+)(?:\.[0-9]++)?(?:[eE][+-]?[0-9]++)?\z/', $raw)) {
            throw new InvalidArgumentException('decimal() 需要合法的 JSON 数字');
        }
    }
    public function __toString(): string { return $this->raw; }
    public function jsonSerialize(): string { return $this->raw; }
    private function parts(): array {
        $negative = $this->raw[0] === '-';
        [$mantissa, $exponent] = array_pad(explode('e', strtolower(ltrim($this->raw, '-'))), 2, '0');
        [$whole, $fraction] = array_pad(explode('.', $mantissa), 2, '');
        if (abs((int)$exponent) > 10000 || strlen($mantissa) > 10000) {
            throw new RangeException('精确运算仅支持不超过 10000 位的尾数和绝对值不超过 10000 的指数');
        }
        $scale = strlen($fraction) - (int)$exponent;
        return [$negative, ltrim($whole.$fraction.str_repeat('0', max(0, -$scale)), '0') ?: '0', max(0, $scale)];
    }
    private static function result(bool $negative, string $digits, int $scale): self {
        $digits = ltrim($digits, '0');
        if ($digits === '') return new self('0');
        if ($scale > 0) {
            $digits = str_pad($digits, $scale + 1, '0', STR_PAD_LEFT);
            $digits = rtrim(rtrim(substr($digits, 0, -$scale).'.'.substr($digits, -$scale), '0'), '.');
        }
        return new self(($negative ? '-' : '').$digits);
    }
    private function sum($other, bool $subtract): self {
        [$negative, $a, $sa] = $this->parts();
        [$negB, $b, $sb] = decimal($other)->parts();
        $scale = max($sa, $sb);
        $a .= str_repeat('0', $scale - $sa);
        $b .= str_repeat('0', $scale - $sb);
        $n = max(strlen($a), strlen($b));
        $a = str_pad($a, $n, '0', STR_PAD_LEFT);
        $b = str_pad($b, $n, '0', STR_PAD_LEFT);
        $minus = $negative !== ($negB !== $subtract);
        if ($minus && strcmp($a, $b) < 0) {
            [$a, $b] = [$b, $a];
            $negative = !$negative;
        }
        $carry = 0;
        for ($i = $n-1; $i >= 0; --$i) {
            $digit = (int)$a[$i] + ($minus ? -1 : 1) * (int)$b[$i] + $carry;
            $carry = $digit < 0 ? -1 : ($digit >= 10 ? 1 : 0);
            $a[$i] = (string)($digit - 10*$carry);
        }
        return self::result($negative, ($carry ? '1' : '').$a, $scale);
    }
    public function add($value): self { return $this->sum($value, false); }
    public function sub($value): self { return $this->sum($value, true); }
    public function mul($value): self {
        [$negative, $a, $sa] = $this->parts();
        [$negB, $b, $sb] = decimal($value)->parts();
        $n = strlen($a);
        $m = strlen($b);
        if ($n*$m > 1000000) throw new RangeException('精确乘法位数过多');
        $out = str_repeat('0', $n+$m);
        for ($i = $n-1; $i >= 0; --$i) {
            $carry = 0;
            for ($j = $m-1; $j >= 0; --$j) {
                $v = (int)$out[$i+$j+1] + (int)$a[$i] * (int)$b[$j] + $carry;
                $out[$i+$j+1] = (string)($v % 10);
                $carry = intdiv($v, 10);
            }
            $out[$i] = (string)$carry;
        }
        return self::result($negative !== $negB, $out, $sa + $sb);
    }
}

function decimal($value): ExactDecimal {
    if ($value instanceof ExactDecimal) return $value;
    if (!is_string($value) && !is_int($value)) throw new InvalidArgumentException('decimal() 请传入数字字符串、整数或精确数字');
    return new ExactDecimal((string)$value);
}

// Escape literal leading NULs before tagging non-native numeric tokens.
// PHP json_decode still handles strings, duplicate keys and object/array shape.
function json_decode_exact(string $text) {
    $encoded = preg_replace_callback('/"(?:[^"\\\\]++|\\\\.)*+"|-?(?:0|[1-9][0-9]*+)(?:\.[0-9]++)?(?:[eE][+-]?[0-9]++)?/', static function ($m) {
        $s = $m[0];
        if ($s[0] === '"') return str_starts_with($s, '"\u0000') ? '"\u0000'.substr($s, 1) : $s;
        if (strpbrk($s, '.eE') === false && (string)(int)$s === $s) return $s;
        return '"\u0000'.$s.'"';
    }, $text);
    if ($encoded === null) throw new RuntimeException('无法无损读取 JSON');
    $value = json_decode($encoded, false, 512, JSON_THROW_ON_ERROR);
    $restore = static function (&$v) use (&$restore) {
        if (is_string($v) && str_starts_with($v, "\0")) {
            $v = str_starts_with($v, "\0\0") ? substr($v, 1) : decimal(substr($v, 1));
        } elseif (is_array($v) || is_object($v)) {
            foreach ($v as &$child) $restore($child);
        }
    };
    $restore($value);
    return $value;
}

function json_encode_exact($value): string {
    $flags = JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES;
    $result = '';
    $float = false;
    $write = static function ($v, $depth) use (&$write, &$result, &$float, $flags) {
        if ($depth > 512) throw new RuntimeException('结果嵌套过深或有循环引用');
        if ($v instanceof ExactDecimal) {
            $result .= (string)$v;
        } elseif ($v instanceof JsonSerializable) {
            $write($v->jsonSerialize(), $depth+1);
        } elseif (is_object($v) || is_array($v)) {
            $list = is_array($v) && array_is_list($v);
            $result .= $list ? '[' : '{';
            $comma = '';
            foreach (is_array($v) ? $v : get_object_vars($v) as $key => $child) {
                $result .= $comma;
                if (!$list) $result .= json_encode((string)$key, $flags).':';
                $write($child, $depth+1);
                $comma = ',';
            }
            $result .= $list ? ']' : '}';
        } else {
            if (is_float($v)) $float = true;
            $result .= json_encode($v, $flags);
        }
    };
    $write($value, 0);
    if ($float) error_log('结果包含 PHP 原生浮点数，可能有精度损失。精确计算请用 decimal() 和数字字符串。');
    return $result;
}

$result = json_encode_exact(transform(json_decode_exact(file_get_contents("/data.json"))));
echo "\n__TOOLBOX_RESULT__", $result;
`
};
