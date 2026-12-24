// Reads each claim the way Argo CD does, for fuzz.mjs. One base64 file per
// line in, one JSON array of documents (or null for an error) per line out.
package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"

	"k8s.io/apimachinery/pkg/util/yaml"
)

func read(file []byte) ([]json.RawMessage, error) {
	docs := []json.RawMessage{}
	d := yaml.NewYAMLOrJSONDecoder(bytes.NewReader(file), 4096)
	for {
		var v json.RawMessage
		if err := d.Decode(&v); errors.Is(err, io.EOF) {
			return docs, nil
		} else if err != nil {
			return nil, err
		}
		if len(v) > 0 && !bytes.Equal(v, []byte("null")) {
			docs = append(docs, v)
		}
	}
}

func main() {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(nil, 1<<20)
	out := bufio.NewWriter(os.Stdout)
	for in.Scan() {
		file, err := base64.StdEncoding.DecodeString(in.Text())
		if err != nil {
			panic(err)
		}
		docs, err := read(file)
		line, merr := json.Marshal(docs)
		if err != nil || merr != nil {
			line = []byte("null")
		}
		fmt.Fprintf(out, "%s\n", line)
	}
	if in.Err() != nil {
		panic(in.Err())
	}
	if err := out.Flush(); err != nil {
		panic(err)
	}
}
