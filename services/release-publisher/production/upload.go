package publisher

import (
 "bytes"
 "errors"
 "os"
)

// appendPart 由持有写锁的上传处理器调用。路径来自服务端已验证的候选清单。
func appendPart(path string, offset, total int64, data []byte) error {
 n := int64(len(data))
 if n == 0 || n > maxUploadPart || offset < 0 || offset > total-n { return errors.New("invalid part bounds") }
 file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
 if err != nil { return err }
 defer file.Close()
 info, err := file.Stat()
 if err != nil { return err }
 if offset > info.Size() { return errors.New("missing previous part") }
 overlap := info.Size()-offset
 if overlap > n { overlap=n }
 if overlap > 0 {
  previous := make([]byte,overlap)
  if _,err=file.ReadAt(previous,offset); err != nil {return err}
  if !bytes.Equal(previous,data[:overlap]) {return errors.New("part conflicts with persisted bytes")}
 }
 if overlap < n {
  if _,err=file.WriteAt(data[overlap:],offset+overlap); err != nil {return err}
 }
 return file.Sync()
}
