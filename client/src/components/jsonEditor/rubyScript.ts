export const rubyScript = {
	command: ["ruby", "/script.rb"], name: "script.rb",
	header: 'require "json"; require "bigdecimal"\ndef transform(data)\n',
	footer: String.raw`
end

# BigDecimal may return Infinity or zero for exponents outside its native range.
class ToolboxDecimal
  def self.new(token)
    number = BigDecimal(token)
    if !number.finite? || (number.zero? && token.split(/[eE]/, 2).first.match?(/[1-9]/))
      raise RangeError, "数字超出 BigDecimal 范围"
    end
    number
  end
end

class BigDecimal
  def to_json(*)
    raise RangeError, "不能输出非有限 BigDecimal" unless finite?
    exponent.between?(-6, 21) ? to_s("F") : to_s
  end
end

value = transform(JSON.parse(File.read("/data.json"), decimal_class: ToolboxDecimal))
puts "\n__TOOLBOX_RESULT__" + JSON.generate(value)
`
};
