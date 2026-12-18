// gojqeval evaluates one jq expression with gojq v0.12.19.
//
// gh 2.105.0 applies `gh api --jq` through go-gh v2.17.0 pkg/jq.EvaluateFormatted,
// which parses, compiles, and runs the expression with this same gojq module
// (cli/cli v2.105.0 go.mod). Scalar results are written as raw text, and every
// other result is compact JSON, each followed by a newline.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"strconv"

	"github.com/itchyny/gojq"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: gojqeval EXPR")
		os.Exit(2)
	}
	query, err := gojq.Parse(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	code, err := gojq.Compile(query, gojq.WithEnvironLoader(func() []string {
		return os.Environ()
	}))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	raw, err := io.ReadAll(os.Stdin)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	var data any
	if err := json.Unmarshal(raw, &data); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	iter := code.Run(data)
	for {
		v, ok := iter.Next()
		if !ok {
			break
		}
		if err, isErr := v.(error); isErr {
			var halt *gojq.HaltError
			if errors.As(err, &halt) && halt.Value() == nil {
				break
			}
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		if text, ok := scalarToString(v); ok {
			if _, err := fmt.Fprintln(os.Stdout, text); err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
			continue
		}
		encoded, err := json.Marshal(v)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		if _, err := os.Stdout.Write(append(encoded, '\n')); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	}
}

func scalarToString(input any) (string, bool) {
	switch tt := input.(type) {
	case string:
		return tt, true
	case float64:
		if math.Trunc(tt) == tt {
			return strconv.FormatFloat(tt, 'f', 0, 64), true
		}
		return strconv.FormatFloat(tt, 'f', 2, 64), true
	case nil:
		return "", true
	case bool:
		return fmt.Sprintf("%v", tt), true
	default:
		return "", false
	}
}
