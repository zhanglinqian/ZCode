package publisher

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// 签名交接：构建机冻结待签件后，签名身份只能读取冻结目录并回传旁路文件。
// 完整候选暂存时按路径、长度和摘要复用冻结文件，构建机不必重传安装包。

type handoffTask struct {
	Manifest  string `json:"manifest"`
	Signature string `json:"signature"`
}

// 单个旁路文件上限：签名、入口清单和校验和都远小于此，超限即视为误用。
const sidecarLimit = 1 << 20

// signable 报告是否有任何签名身份能签该平台。
func signable(signers map[string][]string, platform string) bool {
	for _, platforms := range signers {
		for _, p := range platforms {
			if p == platform {
				return true
			}
		}
	}
	return false
}

func taskID(path string) string {
	return strings.TrimSuffix(filepath.Base(path), ".task")
}

// handoffOpen 判断候选是否为未完成的待签任务；只开放待签任务的冻结文件，
// 普通候选即使短暂处于冻结态也不对签名身份可见。
func handoffOpen(root, dir string) bool {
	id := filepath.Base(dir)
	if _, err := os.Stat(filepath.Join(root, id+".task")); err != nil {
		return false
	}
	_, err := os.Stat(filepath.Join(root, id+".done"))
	return os.IsNotExist(err)
}

func readTask(path string) (handoffTask, releaseManifest, []byte, error) {
	var task handoffTask
	var m releaseManifest
	data, err := os.ReadFile(path)
	if err != nil {
		return task, m, nil, err
	}
	if err = json.Unmarshal(data, &task); err != nil {
		return task, m, nil, err
	}
	raw, err := base64.StdEncoding.DecodeString(task.Manifest)
	if err != nil {
		return task, m, nil, err
	}
	return task, m, raw, json.Unmarshal(raw, &m)
}

// pendingHandoffs 只列出指定产品内、签名身份可签且仍未完成的任务。
func pendingHandoffs(root, product string, platforms []string) ([]handoffTask, []string, error) {
	tasks, err := filepath.Glob(filepath.Join(root, "*.task"))
	if err != nil {
		return nil, nil, err
	}
	list, ids := []handoffTask{}, []string{}
	for _, path := range tasks {
		if _, err = os.Stat(filepath.Join(root, taskID(path)+".done")); err == nil {
			continue
		} else if !os.IsNotExist(err) {
			return nil, nil, err
		}
		task, m, _, err := readTask(path)
		if err != nil {
			return nil, nil, err
		}
		taskProduct, err := productOf(m.Product)
		if err != nil {
			return nil, nil, err
		}
		if taskProduct != product {
			continue
		}
		for _, platform := range platforms {
			if platform == m.Platform {
				list, ids = append(list, task), append(ids, taskID(path))
				break
			}
		}
	}
	return list, ids, nil
}

// sendFile 输出冻结目录内的普通文件；拒绝符号链接，避免读出候选之外的内容。
func sendFile(path string, w http.ResponseWriter) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("not a regular file")
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = io.Copy(w, f)
	return err
}

func sidecarName(name string, m releaseManifest) error {
	if !fs.ValidPath(name) || name == "." || filepath.Base(name) != name {
		return errors.New("invalid sidecar name")
	}
	// 旁路文件不得与候选内文件同名，防止取回时被误当作已上传的产物。
	for _, f := range m.Files {
		if f.Path == name {
			return errors.New("sidecar conflicts with candidate file")
		}
	}
	return nil
}

func readSidecar(w http.ResponseWriter, r *http.Request, m releaseManifest) (string, []byte, error) {
	name := r.URL.Query().Get("name")
	if err := sidecarName(name, m); err != nil {
		return "", nil, err
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, sidecarLimit))
	if err != nil || len(data) == 0 {
		return "", nil, errors.New("invalid sidecar body")
	}
	return name, data, nil
}

func loadSidecar(dir, name string) ([]byte, error) {
	if !fs.ValidPath(name) || name == "." || filepath.Base(name) != name {
		return nil, errors.New("invalid sidecar name")
	}
	path := filepath.Join(dir+".handoff", name)
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > sidecarLimit {
		return nil, errors.New("invalid sidecar")
	}
	return os.ReadFile(path)
}

// reuseFrozen 把完整候选里与未完成待签任务一致的文件硬链接进上传目录。
// 冻结文件已通过摘要校验且不再改动，共享 inode 不会让新候选获得改写旧内容的能力。
func reuseFrozen(root, dir string, m releaseManifest) error {
	if m.Handoff {
		return nil
	}
	tasks, err := filepath.Glob(filepath.Join(root, "*.task"))
	if err != nil {
		return err
	}
	used := []string{}
	for _, path := range tasks {
		id := taskID(path)
		if _, err = os.Stat(filepath.Join(root, id+".done")); err == nil {
			continue
		} else if !os.IsNotExist(err) {
			return err
		}
		_, task, _, err := readTask(path)
		if err != nil {
			return err
		}
		// 只复用同产品同平台的冻结件：两个产品的同平台同版本目录互不相干。
		taskProduct, err := productOf(task.Product)
		if err != nil {
			return err
		}
		if taskProduct != m.Product || task.Platform != m.Platform {
			continue
		}
		linked := false
		for _, f := range m.Files {
			for _, frozen := range task.Files {
				if frozen.Path != f.Path || frozen.Size != f.Size || frozen.SHA256 != f.SHA256 {
					continue
				}
				target := filepath.Join(dir, f.Path)
				if err = os.MkdirAll(filepath.Dir(target), 0700); err != nil {
					return err
				}
				if err = os.Link(filepath.Join(root, id+".frozen", frozen.Path), target); err != nil && !errors.Is(err, fs.ErrExist) {
					return err
				}
				linked = true
			}
		}
		if linked {
			used = append(used, id)
		}
	}
	if len(used) == 0 {
		return nil
	}
	record, err := json.Marshal(used)
	if err != nil {
		return err
	}
	return atomicFile(dir+".links", record, 0600)
}

// completeHandoffs 在完整候选封存成功后标记被复用的待签任务，使其不再出现在待签列表。
func completeHandoffs(root, id string) error {
	data, err := os.ReadFile(filepath.Join(root, id+".links"))
	if os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return err
	}
	var used []string
	if err = json.Unmarshal(data, &used); err != nil {
		return err
	}
	for _, task := range used {
		if err = atomicFile(filepath.Join(root, task+".done"), []byte(id+"\n"), 0600); err != nil {
			return err
		}
	}
	return nil
}

func fileIndex(r *http.Request, m releaseManifest) (int, error) {
	i, e := strconv.Atoi(r.URL.Query().Get("file"))
	if e != nil || i < 0 || i >= len(m.Files) {
		return 0, errors.New("invalid index")
	}
	return i, nil
}
