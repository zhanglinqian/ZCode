package publisher

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

const diskReserve uint64 = 5 << 30

func admit(root, id string, files []artifact) error {
	var fs syscall.Statfs_t
	if err := syscall.Statfs(root, &fs); err != nil {
		return err
	}
	return reserve(root, id, files, uint64(fs.Bavail)*uint64(fs.Bsize))
}

func reserve(root, id string, files []artifact, available uint64) error {
	if available < diskReserve {
		return errors.New("disk reserve exhausted")
	}
	budget := available - diskReserve
	charge := func(candidate string, entries []artifact) error {
		for _, f := range entries {
			var written int64
			info, err := os.Stat(filepath.Join(root, candidate, f.Path))
			if err == nil {
				written = info.Size()
			} else if !os.IsNotExist(err) {
				return err
			}
			if written > f.Size || f.Size < 0 || uint64(f.Size-written) > budget {
				return errors.New("insufficient unreserved space")
			}
			budget -= uint64(f.Size - written)
		}
		return nil
	}
	records, err := filepath.Glob(filepath.Join(root, "*.reservation"))
	if err != nil {
		return err
	}
	for _, record := range records {
		name := filepath.Base(record)
		candidate := name[:len(name)-len(".reservation")]
		if candidate == id {
			continue
		}
		if _, err := os.Stat(filepath.Join(root, candidate)); os.IsNotExist(err) {
			continue
		} else if err != nil {
			return err
		}
		data, err := os.ReadFile(record)
		if err != nil {
			return err
		}
		var entries []artifact
		if err = json.Unmarshal(data, &entries); err != nil {
			return err
		}
		if err = charge(candidate, entries); err != nil {
			return err
		}
	}
	if err = charge(id, files); err != nil {
		return err
	}
	data, err := json.Marshal(files)
	if err != nil {
		return err
	}
	temp, err := os.CreateTemp(root, ".reservation-")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	_, err = temp.Write(data)
	if err == nil {
		err = temp.Sync()
	}
	closeErr := temp.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(temp.Name(), filepath.Join(root, id+".reservation"))
}
