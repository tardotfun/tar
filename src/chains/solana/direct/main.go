// Hands signed transactions straight to the validators whose turn is next, over QUIC.
// It knows nothing about leaders, money or repeats: the caller names the addresses and writes the transactions.
//
// Input, repeated: length of the rest, 4 bytes little-endian; one letter; content.
//
//	P  {"send":["ip:port"],"keep":["ip:port"]}   where to send now, and which lines to hold open
//	T  the transaction
//
// Output: one line of JSON each 250 ms. The program ends when the input closes.
package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
)

const (
	maxFrame    = 1 << 20
	redial      = 10 * time.Second // validators allow about 8 new lines a minute from one address
	dialTimeout = 4 * time.Second
	sendTimeout = 1500 * time.Millisecond
	forget      = time.Minute
	maxWaiting  = 8192
)

type peer struct {
	conn     *quic.Conn
	dialing  bool
	lastDial time.Time
	wanted   time.Time
}

type plan struct {
	Send []string `json:"send"`
	Keep []string `json:"keep"`
}

var (
	mu       sync.Mutex
	peers    = map[string]*peer{}
	sendTo   []string
	waiting  atomic.Int64
	given    atomic.Int64
	streams  atomic.Int64
	failed   atomic.Int64
	noLine   atomic.Int64
	dropped  atomic.Int64
	dials    atomic.Int64
	dialFail atomic.Int64
)

func clientTLS() (*tls.Config, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	t := x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Unix(0, 0), NotAfter: time.Now().AddDate(50, 0, 0)}
	der, err := x509.CreateCertificate(rand.Reader, &t, &t, pub, priv)
	if err != nil {
		return nil, err
	}
	// Validators use self-made certificates. Nothing secret is sent and the transaction is signed, so there is nothing to verify here.
	return &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"solana-tpu"}, Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: priv}}}, nil
}

func dial(tr *quic.Transport, conf *tls.Config, addr string, p *peer) {
	dials.Add(1)
	var conn *quic.Conn
	a, err := net.ResolveUDPAddr("udp", addr)
	if err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), dialTimeout)
		conn, err = tr.Dial(ctx, a, conf, &quic.Config{MaxIdleTimeout: 30 * time.Second, KeepAlivePeriod: 4 * time.Second, DisablePathMTUDiscovery: false})
		cancel()
	}
	mu.Lock()
	p.dialing = false
	if err != nil {
		dialFail.Add(1)
	} else {
		p.conn = conn
	}
	mu.Unlock()
	if err != nil {
		return
	}
	<-conn.Context().Done()
	mu.Lock()
	if p.conn == conn {
		p.conn = nil
	}
	mu.Unlock()
}

func follow(tr *quic.Transport, conf *tls.Config, next plan) {
	mu.Lock()
	defer mu.Unlock()
	now := time.Now()
	sendTo = next.Send
	for _, addr := range next.Keep {
		p := peers[addr]
		if p == nil {
			p = &peer{}
			peers[addr] = p
		}
		p.wanted = now
		if p.conn == nil && !p.dialing && now.Sub(p.lastDial) > redial {
			p.dialing, p.lastDial = true, now
			go dial(tr, conf, addr, p)
		}
	}
	for addr, p := range peers {
		if now.Sub(p.wanted) > forget && !p.dialing {
			if p.conn != nil {
				p.conn.CloseWithError(0, "")
			}
			delete(peers, addr)
		}
	}
}

func deliver(tx []byte) {
	mu.Lock()
	var lines []*quic.Conn
	for _, addr := range sendTo {
		if p := peers[addr]; p != nil && p.conn != nil {
			lines = append(lines, p.conn)
		} else {
			noLine.Add(1)
		}
	}
	mu.Unlock()
	given.Add(1)
	for _, conn := range lines {
		if waiting.Load() >= maxWaiting {
			dropped.Add(1)
			continue
		}
		waiting.Add(1)
		go func() {
			defer waiting.Add(-1)
			ctx, cancel := context.WithTimeout(conn.Context(), sendTimeout)
			defer cancel()
			s, err := conn.OpenUniStreamSync(ctx)
			if err != nil {
				failed.Add(1)
				return
			}
			s.SetWriteDeadline(time.Now().Add(sendTimeout))
			if _, err = s.Write(tx); err != nil {
				s.CancelWrite(0)
				failed.Add(1)
				return
			}
			s.Close()
			streams.Add(1)
		}()
	}
}

func report() {
	mu.Lock()
	open, ready := 0, 0
	for _, p := range peers {
		if p.conn != nil {
			open++
		}
	}
	for _, addr := range sendTo {
		if p := peers[addr]; p != nil && p.conn != nil {
			ready++
		}
	}
	mu.Unlock()
	fmt.Printf(`{"open":%d,"ready":%d,"waiting":%d,"given":%d,"streams":%d,"failed":%d,"noLine":%d,"dropped":%d,"dials":%d,"dialFail":%d}`+"\n",
		open, ready, waiting.Load(), given.Load(), streams.Load(), failed.Load(), noLine.Load(), dropped.Load(), dials.Load(), dialFail.Load())
}

func main() {
	conf, err := clientTLS()
	if err != nil {
		fmt.Fprintln(os.Stderr, "no certificate")
		os.Exit(1)
	}
	udp, err := net.ListenUDP("udp", &net.UDPAddr{})
	if err != nil {
		fmt.Fprintln(os.Stderr, "no UDP socket")
		os.Exit(1)
	}
	udp.SetWriteBuffer(4 << 20)
	udp.SetReadBuffer(4 << 20)
	tr := &quic.Transport{Conn: udp}
	go func() {
		for range time.Tick(250 * time.Millisecond) {
			report()
		}
	}()
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	head := make([]byte, 5)
	for {
		if _, err := io.ReadFull(in, head); err != nil {
			break
		}
		n := binary.LittleEndian.Uint32(head)
		if n == 0 || n > maxFrame {
			fmt.Fprintln(os.Stderr, "bad input")
			os.Exit(1)
		}
		body := make([]byte, n-1)
		if _, err := io.ReadFull(in, body); err != nil {
			break
		}
		switch head[4] {
		case 'P':
			var next plan
			if json.Unmarshal(body, &next) == nil {
				follow(tr, conf, next)
			}
		case 'T':
			deliver(body)
		}
	}
	for i := 0; i < 20 && waiting.Load() > 0; i++ {
		time.Sleep(50 * time.Millisecond)
	}
	report()
	tr.Close()
}
